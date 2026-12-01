import { describe, expect, it, vi } from "vitest";
import { PsaError, parsePsaImages, psaImagesUrl, psaToken, pullPsaImagesForCard } from "@/lib/card-images/psa";
import { fakeDb, makeImage } from "./fixtures";

// The PSA HTTP API is always mocked; no token is needed to run these.

const U = "aaaaaaaa-0000-0000-0000-00000000000a";
const SLAB = { id: 104, user_id: U, cert_number: "12345678", grader: "PSA", title: "slab" };
const FRONT_URL = "https://cdn.psacard.test/certs/12345678/front.jpg";
const BACK_URL = "https://cdn.psacard.test/certs/12345678/back.jpg";

async function psaFetch(o: { status?: number; body?: unknown; headers?: Record<string, string> } = {}) {
  const img = await makeImage("jpeg", { width: 1200, height: 2000 });
  const calls: { url: string; auth: string | null }[] = [];
  const f = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    calls.push({ url, auth });
    if (url.startsWith("https://api.psacard.com/")) {
      return new Response(JSON.stringify(o.body ?? [{ ImageURL: FRONT_URL, IsFrontImage: true }, { ImageURL: BACK_URL, IsFrontImage: false }]), {
        status: o.status ?? 200, headers: { "content-type": "application/json", ...(o.headers ?? {}) },
      });
    }
    return new Response(img as BodyInit, { status: 200, headers: { "content-type": "image/jpeg" } });
  });
  return { f: f as unknown as typeof fetch, calls };
}

describe("token", () => {
  it("missing PSA_API_TOKEN fails clearly and calls nothing (no PSA, no database)", async () => {
    const { f, calls } = await psaFetch();
    const db = fakeDb({ cards: [SLAB] });
    const fromSpy = vi.spyOn(db.db, "from");
    await expect(pullPsaImagesForCard(db.db, { cardId: 104, env: {}, fetch: f })).rejects.toMatchObject({ code: "no_token" });
    expect(calls).toHaveLength(0);
    expect(fromSpy).not.toHaveBeenCalled();
    expect(() => psaToken({ PSA_API_TOKEN: "  " })).toThrow(/PSA_API_TOKEN is not set/);
  });
});

describe("parsePsaImages", () => {
  it("reads { ImageURL, IsFrontImage } lists, tolerates a wrapper and key case", () => {
    expect(parsePsaImages([{ ImageURL: FRONT_URL, IsFrontImage: true }])).toEqual({ front: FRONT_URL, back: null, count: 1 });
    expect(parsePsaImages({ Images: [{ imageUrl: BACK_URL, isFrontImage: false }] })).toEqual({ front: null, back: BACK_URL, count: 1 });
  });
  it("an empty list (pre-2021 slab) is no images, not an error", () => {
    expect(parsePsaImages([])).toEqual({ front: null, back: null, count: 0 });
  });
  it("ignores non-https URLs", () => {
    expect(parsePsaImages([{ ImageURL: "http://x/y.jpg", IsFrontImage: true }]).front).toBeNull();
  });
});

describe("pullPsaImagesForCard", () => {
  it("front-only verification run: one PSA call, one image stored as source=psa", async () => {
    const { f, calls } = await psaFetch();
    const db = fakeDb({ cards: [SLAB] });
    const r = await pullPsaImagesForCard(db.db, { cardId: 104, token: "t0k", fetch: f, sides: ["front"] });
    expect(calls.map((c) => c.url)).toEqual([psaImagesUrl("12345678"), FRONT_URL]);
    expect(calls[0].url).toBe("https://api.psacard.com/publicapi/cert/GetImagesByCertNumber/12345678");
    expect(calls[0].auth).toBe("bearer t0k");
    expect(calls[1].auth).toBeNull(); // token never sent to the image host
    expect(r.sides).toEqual([
      expect.objectContaining({ side: "front", outcome: "stored", width: 1200, height: 2000 }),
      { side: "back", outcome: "skipped_by_option" },
    ]);
    expect(db.images()).toHaveLength(1);
    expect(db.images()[0]).toMatchObject({ source: "psa", side: "front", user_id: U });
    expect(String(db.images()[0].storage_path)).toMatch(new RegExp(`^${U}/cards/104/front/psa-`));
    const rpc = db.log.find((l) => l.op === "rpc:put_card_image")!.args as Record<string, unknown>;
    expect(rpc).toMatchObject({ p_source: "psa", p_replace: false, p_user_id: U });
  });

  it("never calls GetByCertNumber", async () => {
    const { f, calls } = await psaFetch();
    await pullPsaImagesForCard(fakeDb({ cards: [SLAB] }).db, { cardId: 104, token: "t", fetch: f });
    expect(calls.some((c) => /GetByCertNumber/.test(c.url))).toBe(false);
  });

  it("an existing PSA row is kept and no PSA call is spent", async () => {
    const { f, calls } = await psaFetch();
    const existing = { id: 1, user_id: U, card_id: 104, side: "front", source: "psa", storage_path: "old" };
    const db = fakeDb({ cards: [SLAB], card_images: [existing] });
    const r = await pullPsaImagesForCard(db.db, { cardId: 104, token: "t", fetch: f, sides: ["front"] });
    expect(calls).toHaveLength(0);
    expect(r.sides[0]).toEqual({ side: "front", outcome: "kept_existing" });
    expect(db.images()[0].storage_path).toBe("old");
  });

  it("an owner upload is never touched; the PSA scan is added beside it", async () => {
    const { f } = await psaFetch();
    const upload = { id: 2, user_id: U, card_id: 104, side: "front", source: "upload", storage_path: `${U}/cards/104/front/mine.jpg` };
    const db = fakeDb({ cards: [SLAB], card_images: [{ ...upload }], objects: { [upload.storage_path]: new Uint8Array([1]) } });
    await pullPsaImagesForCard(db.db, { cardId: 104, token: "t", fetch: f });
    expect(db.images().find((x) => x.source === "upload")).toEqual(upload);
    expect(db.objects.has(upload.storage_path)).toBe(true);
    expect(db.images().filter((x) => x.source === "psa").map((x) => x.side).sort()).toEqual(["back", "front"]);
    expect(db.writes.filter((w) => w.op === "delete" || w.op === "update")).toHaveLength(0);
  });

  it("429 stops the pull with rate_limited; nothing stored", async () => {
    const { f, calls } = await psaFetch({ status: 429, body: {}, headers: { "retry-after": "3600" } });
    const db = fakeDb({ cards: [SLAB] });
    await expect(pullPsaImagesForCard(db.db, { cardId: 104, token: "t", fetch: f })).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    expect(calls).toHaveLength(1);
    expect(db.images()).toHaveLength(0);
  });

  it("refuses a raw card and a non-PSA slab without calling PSA", async () => {
    const { f, calls } = await psaFetch();
    await expect(pullPsaImagesForCard(fakeDb({ cards: [{ ...SLAB, cert_number: null }] }).db, { cardId: 104, token: "t", fetch: f }))
      .rejects.toMatchObject({ code: "not_psa_slab" });
    await expect(pullPsaImagesForCard(fakeDb({ cards: [{ ...SLAB, grader: "BGS" }] }).db, { cardId: 104, token: "t", fetch: f }))
      .rejects.toBeInstanceOf(PsaError);
    expect(calls).toHaveLength(0);
  });

  it("dry run reads the card but makes no PSA call and no writes", async () => {
    const { f, calls } = await psaFetch();
    const db = fakeDb({ cards: [SLAB] });
    const r = await pullPsaImagesForCard(db.db, { cardId: 104, token: "t", fetch: f, dryRun: true });
    expect(r.called_psa).toBe(false);
    expect(calls).toHaveLength(0);
    expect(db.objects.size).toBe(0);
  });

  it("an empty PSA list reports no_image per side", async () => {
    const { f } = await psaFetch({ body: [] });
    const r = await pullPsaImagesForCard(fakeDb({ cards: [SLAB] }).db, { cardId: 104, token: "t", fetch: f });
    expect(r.sides.map((s) => s.outcome)).toEqual(["no_image", "no_image"]);
  });
});

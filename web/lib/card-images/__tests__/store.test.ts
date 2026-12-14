import { describe, expect, it } from "vitest";
import { BAD_TYPE_OR_SIZE } from "@/lib/card-images/constants";
import { finalizeUpload, removeUpload, signUpload, swapSides } from "@/lib/card-images/store";
import { inboxPath, validateFinalizeRequest } from "@/lib/card-images/validate";
import { fakeDb, makeImage } from "./fixtures";

const U = "aaaaaaaa-0000-0000-0000-00000000000a";
const IN_F = "11111111-1111-4111-8111-111111111111";
const IN_B = "22222222-2222-4222-8222-222222222222";
const CARD = { id: 104, user_id: U, cert_number: "12345678", grader: "PSA", title: "slab" };

function req(side: "front" | "back", inboxUuid: string, ext = "jpg") {
  const r = validateFinalizeRequest({ card_id: 104, side, inbox_path: inboxPath(U, 104, side, inboxUuid, ext), filename: `IMG.${ext}` }, U);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}
const psaRow = { id: 1, user_id: U, card_id: 104, side: "front", source: "psa", storage_path: `${U}/cards/104/front/psa-x.jpg`, thumb_path: `${U}/cards/104/front/psa-x_thumb.webp`, preview_path: null, ebay_path: null, width: 1000, height: 1400, bytes: 10, mime: "image/jpeg", sha256: "a".repeat(64) };

describe("sign", () => {
  it("returns a signed upload URL into this card's inbox", async () => {
    const f = fakeDb({ cards: [CARD] });
    const r = await signUpload(f.db, U, { card_id: 104, side: "back", mime: "image/heic", ext: "heic", bytes: 10, filename: null }, IN_B);
    expect(r.ok && r.value.path).toBe(`${U}/cards/104/back/inbox/${IN_B}.heic`);
  });

  it("refuses a card the session cannot see (RLS)", async () => {
    const f = fakeDb({ cards: [] });
    const r = await signUpload(f.db, U, { card_id: 104, side: "front", mime: "image/jpeg", ext: "jpg", bytes: 10, filename: null });
    expect(r).toMatchObject({ ok: false, status: 404 });
    expect(f.log.some((l) => l.op === "createSignedUploadUrl")).toBe(false);
  });
});

describe("finalize", () => {
  it("stores original + thumb + preview, upserts the upload row, deletes the inbox, signs URLs", async () => {
    const r0 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], objects: { [r0.inbox_path]: await makeImage("jpeg", { exif: true }) } });
    const r = await finalizeUpload(f.db, U, r0, { uuid: "33333333-3333-4333-8333-333333333333" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ side: "front", replaced: false, width: 700, height: 980, mime: "image/jpeg" });
    expect(r.value.urls.thumb).toContain("_thumb.webp");
    expect([...f.objects.keys()].sort()).toEqual([
      `${U}/cards/104/front/33333333-3333-4333-8333-333333333333.jpg`,
      `${U}/cards/104/front/33333333-3333-4333-8333-333333333333_preview.webp`,
      `${U}/cards/104/front/33333333-3333-4333-8333-333333333333_thumb.webp`,
    ]);
    const rpc = f.log.find((l) => l.op === "rpc:put_card_image")!.args as Record<string, unknown>;
    expect(rpc).toMatchObject({ p_source: "upload", p_replace: true, p_side: "front", p_ebay_path: null, p_mime: "image/jpeg" });
    expect(rpc).not.toHaveProperty("p_user_id"); // session client: auth.uid() supplies it
  });

  it("rejects a non-image with Daisy's copy and drops the inbox (Retry cannot help)", async () => {
    const r0 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], objects: { [r0.inbox_path]: new TextEncoder().encode("GIF89a not allowed") } });
    const r = await finalizeUpload(f.db, U, r0);
    expect(r).toEqual({ ok: false, status: 415, error: BAD_TYPE_OR_SIZE, code: "bad_type" });
    expect(f.objects.size).toBe(0);
    expect(f.images()).toHaveLength(0);
  });

  it("rejects a too-small image (422) with a size message", async () => {
    const r0 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], objects: { [r0.inbox_path]: await makeImage("png", { width: 200, height: 280 }) } });
    const r = await finalizeUpload(f.db, U, r0);
    expect(r).toMatchObject({ ok: false, status: 422, code: "too_small" });
  });

  it("missing inbox object -> 404 inbox_missing", async () => {
    const f = fakeDb({ cards: [CARD] });
    expect(await finalizeUpload(f.db, U, req("front", IN_F))).toMatchObject({ ok: false, status: 404, code: "inbox_missing" });
  });

  it("replace: new objects in, old objects and inbox out, same row", async () => {
    const r1 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], objects: { [r1.inbox_path]: await makeImage("jpeg") } });
    await finalizeUpload(f.db, U, r1, { uuid: "44444444-4444-4444-8444-444444444444" });
    const r2 = req("front", IN_B, "webp");
    f.objects.set(r2.inbox_path, await makeImage("webp"));
    const r = await finalizeUpload(f.db, U, r2, { uuid: "55555555-5555-4555-8555-555555555555" });
    expect(r.ok && r.value.replaced).toBe(true);
    expect([...f.objects.keys()].every((k) => k.includes("55555555"))).toBe(true);
    expect(f.images()).toHaveLength(1);
    expect(f.images()[0].mime).toBe("image/webp");
  });

  it("an upload beside an existing PSA scan leaves the PSA row and its objects alone", async () => {
    const r0 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], card_images: [{ ...psaRow }], objects: { [psaRow.storage_path]: new Uint8Array([1]), [r0.inbox_path]: await makeImage("jpeg") } });
    const r = await finalizeUpload(f.db, U, r0);
    expect(r.ok && r.value.replaced).toBe(false);
    expect(f.images().map((x) => `${x.source}:${x.side}`).sort()).toEqual(["psa:front", "upload:front"]);
    expect(f.images().find((x) => x.source === "psa")).toEqual(psaRow);
    expect(f.objects.has(psaRow.storage_path)).toBe(true);
  });

  it("front and back finalize concurrently into separate rows", async () => {
    const rf = req("front", IN_F);
    const rb = req("back", IN_B, "png");
    const f = fakeDb({ cards: [CARD], objects: { [rf.inbox_path]: await makeImage("jpeg"), [rb.inbox_path]: await makeImage("png") } });
    const [a, b] = await Promise.all([finalizeUpload(f.db, U, rf), finalizeUpload(f.db, U, rb)]);
    expect(a.ok && b.ok).toBe(true);
    expect(f.images().map((x) => `${x.side}:${x.mime}`).sort()).toEqual(["back:image/png", "front:image/jpeg"]);
    expect(f.objects.has(rf.inbox_path) || f.objects.has(rb.inbox_path)).toBe(false);
  });

  it("a failed row write removes the new objects and KEEPS the inbox for Retry", async () => {
    const r0 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], objects: { [r0.inbox_path]: await makeImage("jpeg") } });
    f.fail.rpc = "put_card_image";
    const r = await finalizeUpload(f.db, U, r0);
    expect(r).toMatchObject({ ok: false, status: 500 });
    expect([...f.objects.keys()]).toEqual([r0.inbox_path]);
  });

  it("a failed Storage write cleans up what it wrote and keeps the inbox", async () => {
    const r0 = req("front", IN_F);
    const f = fakeDb({ cards: [CARD], objects: { [r0.inbox_path]: await makeImage("jpeg") } });
    f.fail.upload = (p) => p.endsWith("_preview.webp");
    const r = await finalizeUpload(f.db, U, r0);
    expect(r).toMatchObject({ ok: false, status: 502 });
    expect([...f.objects.keys()]).toEqual([r0.inbox_path]);
    expect(f.images()).toHaveLength(0);
  });
});

describe("remove / swap", () => {
  it("remove deletes only the upload row for that side, and its objects", async () => {
    const up = { ...psaRow, id: 2, source: "upload", storage_path: `${U}/cards/104/front/u.jpg`, thumb_path: `${U}/cards/104/front/u_thumb.webp` };
    const f = fakeDb({
      cards: [CARD], card_images: [{ ...psaRow }, up],
      objects: { [psaRow.storage_path]: new Uint8Array([1]), [up.storage_path]: new Uint8Array([1]), [up.thumb_path]: new Uint8Array([1]) },
    });
    const r = await removeUpload(f.db, 104, "front");
    expect(r).toEqual({ ok: true, value: { removed: true } });
    expect(f.images().map((x) => x.source)).toEqual(["psa"]);
    expect([...f.objects.keys()]).toEqual([psaRow.storage_path]);
    const del = f.writes.find((w) => w.op === "delete")!;
    expect(del.filters).toContainEqual(["eq", "source", "upload"]);
  });

  it("swap calls swap_card_image_sides and reports the count", async () => {
    const f = fakeDb({ cards: [CARD], card_images: [{ ...psaRow, id: 3, source: "upload", storage_path: "x" }] });
    expect(await swapSides(f.db, 104)).toEqual({ ok: true, value: { swapped: 1 } });
    expect(f.images()[0].side).toBe("back");
  });
});

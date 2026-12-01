import { describe, expect, it } from "vitest";
import type { CardImageRow } from "@/lib/card-images/constants";
import { CardNotFound, listingImageBytes, listingImagesForCard, listingImagesFromRows } from "@/lib/card-images/listing";
import { fakeDb } from "./fixtures";

const U = "aaaaaaaa-0000-0000-0000-00000000000a";
let n = 0;
const row = (card_id: number, side: "front" | "back", source: "upload" | "psa", o: Partial<CardImageRow> = {}): CardImageRow => ({
  id: ++n, card_id, side, source,
  storage_path: `${U}/cards/${card_id}/${side}/${source}-${n}.jpg`,
  thumb_path: null, preview_path: null, ebay_path: null,
  width: 1600, height: 2240, bytes: 3_000_000, mime: "image/jpeg", sha256: "b".repeat(64), ...o,
});

describe("listingImagesFromRows", () => {
  it("upload overrides PSA, per side", () => {
    const r = listingImagesFromRows(1, [row(1, "front", "psa"), row(1, "front", "upload"), row(1, "back", "psa")], true);
    expect([r.front?.source, r.back?.source]).toEqual(["upload", "psa"]);
    expect(r.missing).toEqual([]);
    expect(r.publishable).toBe(true);
  });

  it("PSA is used when there is no upload (slab)", () => {
    const r = listingImagesFromRows(1, [row(1, "front", "psa"), row(1, "back", "psa")], true);
    expect([r.front?.source, r.back?.source]).toEqual(["psa", "psa"]);
  });

  it("raw card: no PSA fallback, missing front blocks publish", () => {
    const r = listingImagesFromRows(1, [row(1, "front", "psa"), row(1, "back", "upload")], false);
    expect(r.front).toBeNull();
    expect(r.missing).toEqual(["front"]);
    expect(r.publishable).toBe(false);
  });

  it("missing back is reported but still publishable", () => {
    const r = listingImagesFromRows(1, [row(1, "front", "upload")], false);
    expect(r).toMatchObject({ missing: ["back"], publishable: true });
  });

  it("uses ebay_path (JPEG) when finalize wrote one, else the original", () => {
    const big = row(1, "front", "upload", { mime: "image/png", ebay_path: `${U}/cards/1/front/x_ebay.jpg` });
    const r = listingImagesFromRows(1, [big, row(1, "back", "upload", { mime: "image/webp" })], false);
    expect(r.front).toMatchObject({ path: big.ebay_path, mime: "image/jpeg", derivative: true });
    expect(r.back).toMatchObject({ mime: "image/webp", derivative: false });
  });
});

describe("listingImagesForCard / listingImageBytes (db)", () => {
  it("reads the card's cert and rows, applies precedence, downloads bytes", async () => {
    const psa = row(7, "front", "psa");
    const f = fakeDb({
      cards: [{ id: 7, user_id: U, cert_number: "123" }],
      card_images: [psa, row(8, "front", "upload")],
      objects: { [psa.storage_path]: new Uint8Array([9, 9, 9]) },
    });
    const r = await listingImagesForCard(f.db, 7);
    expect(r.front?.path).toBe(psa.storage_path);
    expect(r.missing).toEqual(["back"]);
    expect([...(await listingImageBytes(f.db, r.front!))]).toEqual([9, 9, 9]);
  });

  it("same rows, card without a cert: nothing to list", async () => {
    const f = fakeDb({ cards: [{ id: 7, user_id: U, cert_number: null }], card_images: [row(7, "front", "psa")] });
    expect((await listingImagesForCard(f.db, 7)).publishable).toBe(false);
  });

  it("unknown card throws CardNotFound", async () => {
    await expect(listingImagesForCard(fakeDb().db, 99)).rejects.toBeInstanceOf(CardNotFound);
  });
});

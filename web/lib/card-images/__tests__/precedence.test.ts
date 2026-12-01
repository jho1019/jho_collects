import { describe, expect, it } from "vitest";
import { hasCert, pickSide, primaryFronts, primaryImages } from "@/lib/card-images/precedence";

type R = { card_id: number; side: "front" | "back"; source: "upload" | "psa"; tag: string };
const r = (card_id: number, side: R["side"], source: R["source"], tag = `${source}-${side}`): R => ({ card_id, side, source, tag });

describe("image precedence (upload, else PSA for slabs, else missing)", () => {
  it("an owner upload overrides the PSA scan on that side only", () => {
    const rows = [r(1, "front", "psa"), r(1, "front", "upload"), r(1, "back", "psa")];
    const p = primaryImages(rows, true);
    expect(p.front?.tag).toBe("upload-front");
    expect(p.back?.tag).toBe("psa-back");
  });

  it("a slab with only PSA scans uses them (PSA is the default primary)", () => {
    const p = primaryImages([r(1, "back", "psa"), r(1, "front", "psa")], true);
    expect(p.front?.tag).toBe("psa-front");
    expect(p.back?.tag).toBe("psa-back");
  });

  it("a raw card (no cert) never falls back to a PSA row", () => {
    const p = primaryImages([r(1, "front", "psa"), r(1, "back", "upload")], false);
    expect(p.front).toBeNull();
    expect(p.back?.tag).toBe("upload-back");
  });

  it("no rows: both sides missing", () => {
    expect(primaryImages([], true)).toEqual({ front: null, back: null });
    expect(pickSide([], "front", false)).toBeNull();
  });

  it("hasCert treats null / blank as raw", () => {
    expect(hasCert({ cert_number: "12345678" })).toBe(true);
    expect(hasCert({ cert_number: "  " })).toBe(false);
    expect(hasCert({ cert_number: null })).toBe(false);
    expect(hasCert({})).toBe(false);
  });

  it("primaryFronts: one front per card, per card's own cert", () => {
    const rows = [r(1, "front", "psa"), r(2, "front", "psa"), r(3, "front", "upload"), r(3, "front", "psa"), r(4, "back", "upload")];
    const m = primaryFronts(rows, [
      { id: 1, cert_number: "111" },
      { id: 2, cert_number: null },
      { id: 3, cert_number: "333" },
      { id: 4, cert_number: null },
      { id: 5, cert_number: "555" },
    ]);
    expect([...m.entries()].map(([id, x]) => `${id}:${x.tag}`)).toEqual(["1:psa-front", "3:upload-front"]);
  });
});

import { describe, expect, it } from "vitest";
import { groupHidden, resolveSealedImage, sealedGroupKey } from "@/lib/sealed-images/precedence";

const up = { id: 1, source: "upload" as const, storage_path: "u/sealed/upload/a.webp", thumb_path: "u/sealed/upload/a_t.webp" };
const st = { id: 2, source: "stock" as const, storage_path: "u/sealed/stock/b.webp", thumb_path: "u/sealed/stock/b_t.webp" };

describe("resolveSealedImage", () => {
  it("owner upload beats stock, in any order", () => {
    expect(resolveSealedImage([st, up], { hideStock: false })).toMatchObject({ source: "upload", id: 1 });
    expect(resolveSealedImage([up, st], { hideStock: false })?.storage_path).toBe(up.storage_path);
  });
  it("stock when there is no upload", () => {
    expect(resolveSealedImage([st], { hideStock: false })).toEqual({ source: "stock", id: 2, storage_path: st.storage_path, thumb_path: st.thumb_path });
  });
  it("hidden stock shows nothing", () => {
    expect(resolveSealedImage([st], { hideStock: true })).toBeNull();
  });
  it("hide does not hide the owner upload", () => {
    expect(resolveSealedImage([st, up], { hideStock: true })).toMatchObject({ source: "upload" });
  });
  it("none", () => {
    expect(resolveSealedImage([], { hideStock: false })).toBeNull();
  });
});

describe("groupHidden", () => {
  it("a lot is hidden iff EVERY unit is hidden", () => {
    expect(groupHidden([{ hide_stock_image: true }, { hide_stock_image: true }])).toBe(true);
    expect(groupHidden([{ hide_stock_image: true }, { hide_stock_image: false }])).toBe(false);
    expect(groupHidden([{ hide_stock_image: false }])).toBe(false);
    expect(groupHidden([])).toBe(false);
  });
  it("group key = lot_id, else unit-{id} (same as buildSealedGroups)", () => {
    expect(sealedGroupKey({ lot_id: "L", id: 3 })).toBe("L");
    expect(sealedGroupKey({ lot_id: null, id: 3 })).toBe("unit-3");
  });
});

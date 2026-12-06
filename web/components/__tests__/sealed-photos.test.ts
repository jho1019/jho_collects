import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Sealed photos UI wiring (Daisy's sealed photos spec), checked at source
// level like sealed-editor.test.ts (node, no DOM). Behaviour is in
// lib/sealed-images/__tests__/photoState.test.ts.
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

describe("sealed photos wiring", () => {
  const photo = read("../SealedPhoto.tsx");
  const ed = read("../SealedEditor.tsx");
  const tab = read("../SealedInventory.tsx");
  const page = read("../../app/(app)/inventory/page.tsx");
  const board = read("../dashboard/SealedBoard.tsx");

  it("page loads photos once, server-side, and passes them down", () => {
    expect(page.match(/loadSealedPhotos\(/g)).toHaveLength(1);
    expect(page).toContain("photos={photos}");
  });

  it("thumbs on lot headers and standalone rows only (4 places), never unit rows", () => {
    expect(tab.match(/<SealedThumb /g)).toHaveLength(4);
    expect(tab.match(/photos\?\.\[g\.key\]/g)).toHaveLength(2);
    expect(tab.match(/photos\?\.\[single\.key\]/g)).toHaveLength(2);
  });

  it("list img is lazy, async, the thumb URL, alt = product name", () => {
    expect(photo).toContain('<img src={image.thumbUrl} alt={name} loading="lazy" decoding="async"');
    expect(photo).toContain("const HOVER_MS = 300;");
    expect(photo).toContain('className="sp-pop pop" aria-hidden="true"');
    expect(photo).toContain("<img src={image.mainUrl}");
  });

  it("file input: image/* and never capture", () => {
    expect(photo).toContain('accept={PHOTO_ACCEPT}');
    expect(photo).not.toMatch(/capture=/);
  });

  it("editor: block in the product section, mini thumb in unit edit, photo not in the dirty check", () => {
    expect(ed).toContain("<SealedPhotoBlock");
    expect(ed).toContain("<SealedMiniThumb");
    expect(ed).toContain('isDirty(payMode, values, base) || (mode === "add" && photo.local != null)');
  });

  it("the dashboard sealed board gets no photo", () => {
    expect(board).not.toMatch(/SealedThumb|sealed-images|thumbUrl/);
  });
});

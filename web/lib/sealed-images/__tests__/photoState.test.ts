import { describe, expect, it } from "vitest";
import { BAD_TYPE_OR_SIZE, MAX_UPLOAD_BYTES } from "@/lib/sealed-images/constants";
import {
  ADD_PHOTO_FAILED,
  PHOTO_REMOVED,
  PHOTO_SAVED,
  STOCK_HIDDEN,
  STOCK_RESTORED,
  addPhotoOutcome,
  photoOpToast,
  checkPhotoFile,
  initialPhotoState,
  photoForName,
  photoReducer,
  photoView,
  planAddPhoto,
  shownImage,
  type PhotoAction,
  type PhotoState,
  type SealedPhotoMap,
} from "@/lib/sealed-images/photoState";
import { loadSealedPhotos } from "@/lib/sealed-images/store";
import { fakeDb } from "./fixtures";

const UP = { thumbUrl: "u_t", mainUrl: "u" };
const ST = { thumbUrl: "s_t", mainUrl: "s" };
const run = (s: PhotoState, ...as: PhotoAction[]) => as.reduce(photoReducer, s);
const edit = (s: PhotoState) => photoView(s, { add: false });

describe("checkPhotoFile", () => {
  it("accepts JPG / PNG / WEBP / HEIC up to 15 MB", () => {
    for (const [name, type, ct] of [
      ["a.jpg", "image/jpeg", "image/jpeg"],
      ["a.jpg", "image/jpg", "image/jpeg"],
      ["a.png", "image/png", "image/png"],
      ["a.webp", "image/webp", "image/webp"],
      ["a.heic", "image/heic", "image/heic"],
      ["a.HEIC", "", "image/heic"],
      ["a.heif", "application/octet-stream", "image/heif"],
    ]) {
      expect(checkPhotoFile({ name, type, size: 1000 })).toEqual({ ok: true, contentType: ct });
    }
    expect(checkPhotoFile({ name: "a.jpg", type: "image/jpeg", size: MAX_UPLOAD_BYTES }).ok).toBe(true);
  });
  it("refuses other types, empty and oversize files with the spec message", () => {
    for (const f of [
      { name: "a.gif", type: "image/gif", size: 10 },
      { name: "a.pdf", type: "application/pdf", size: 10 },
      { name: "a.avif", type: "image/avif", size: 10 },
      { name: "a.jpg", type: "text/plain", size: 10 }, // a real type that isn't an image wins over the extension
      { name: "noext", type: "", size: 10 },
      { name: "a.jpg", type: "image/jpeg", size: 0 },
      { name: "a.jpg", type: "image/jpeg", size: MAX_UPLOAD_BYTES + 1 },
    ]) {
      expect(checkPhotoFile(f)).toEqual({ ok: false, error: BAD_TYPE_OR_SIZE });
    }
    expect(BAD_TYPE_OR_SIZE).toBe("Use JPG, PNG, HEIC or WEBP under 15 MB");
  });
});

describe("photoView: the four resting states", () => {
  it("none: NO PHOTO, Upload your own, no Remove, no stock link", () => {
    const v = edit(initialPhotoState(null));
    expect(v).toMatchObject({ kind: "none", label: "NO PHOTO", src: null, primary: "Upload your own", canRemove: false, stockLink: null });
  });
  it("stock: STOCK IMAGE, Upload your own, hide link, main image in the tile", () => {
    const v = edit(initialPhotoState({ stock: ST }));
    expect(v).toMatchObject({ kind: "stock", label: "STOCK IMAGE", src: "s", primary: "Upload your own", canRemove: false, stockLink: "hide" });
  });
  it("owner: YOUR PHOTO, Replace, Remove; confirm text depends on stock", () => {
    const withStock = edit(initialPhotoState({ upload: UP, stock: ST }));
    expect(withStock).toMatchObject({ kind: "owner", label: "YOUR PHOTO", src: "u", primary: "Replace", canRemove: true, stockLink: null });
    expect(withStock.removeConfirm).toBe("Remove your photo? The stock image will show instead.");
    expect(edit(initialPhotoState({ upload: UP })).removeConfirm).toBe("Remove your photo? No photo will show.");
    // a hidden lot won't show its stock after a remove either
    expect(edit(initialPhotoState({ upload: UP, stock: ST, hidden: true })).removeConfirm).toBe("Remove your photo? No photo will show.");
  });
  it("hidden: the empty state, NO PHOTO, then 'Show stock image' to undo", () => {
    const v = edit(initialPhotoState({ stock: ST, hidden: true }));
    expect(v).toMatchObject({ kind: "none", label: "NO PHOTO", src: null, primary: "Upload your own", stockLink: "show" });
  });
  it("hiding never hides an upload", () => {
    expect(edit(initialPhotoState({ upload: UP, stock: ST, hidden: true }))).toMatchObject({ kind: "owner", src: "u", stockLink: null });
  });
});

describe("photoReducer transitions", () => {
  it("stock → uploading (dimmed local preview, progress, YOUR PHOTO) → owner", () => {
    let s = run(initialPhotoState({ stock: ST }), { type: "start", preview: "blob:1" });
    expect(edit(s)).toMatchObject({ label: "YOUR PHOTO", src: "blob:1", uploading: 0, busy: true });
    s = run(s, { type: "progress", progress: 0.4 }, { type: "progress", progress: 0.2 }, { type: "progress", progress: 7 });
    expect(edit(s).uploading).toBe(1); // monotonic, clamped
    s = run(s, { type: "saved", upload: UP });
    expect(edit(s)).toMatchObject({ kind: "owner", src: "u", uploading: null, busy: false, primary: "Replace" });
    expect(s.justSaved).toBe(true);
    expect(run(s, { type: "settled" }).justSaved).toBe(false);
  });
  it("uploading → error keeps the preview, Retry → uploading again", () => {
    let s = run(initialPhotoState(null), { type: "start", preview: "blob:1" }, { type: "failed", message: "Upload failed", retry: true });
    expect(edit(s)).toMatchObject({ kind: "none", src: "blob:1", failed: { message: "Upload failed", retry: true }, uploading: null, busy: false });
    s = run(s, { type: "start", preview: "blob:1" });
    expect(edit(s)).toMatchObject({ uploading: 0, failed: null });
  });
  it("a refused file (server) shows its message with no preview and no retry", () => {
    const s = run(initialPhotoState({ stock: ST }), { type: "start", preview: "blob:1" }, { type: "failed", message: BAD_TYPE_OR_SIZE, retry: false, preview: null });
    expect(edit(s)).toMatchObject({ src: "s", failed: { message: BAD_TYPE_OR_SIZE, retry: false } });
  });
  it("bad type / size: message only, nothing else changes", () => {
    const s = run(initialPhotoState({ stock: ST }), { type: "invalid", message: BAD_TYPE_OR_SIZE });
    expect(edit(s)).toMatchObject({ kind: "stock", src: "s", notice: BAD_TYPE_OR_SIZE, uploading: null, failed: null });
  });
  it("owner → confirm → removed: back to stock (or none)", () => {
    let s = run(initialPhotoState({ upload: UP, stock: ST }), { type: "askRemove", open: true });
    expect(edit(s).confirming).toBe(true);
    s = run(s, { type: "busy" });
    expect(edit(s)).toMatchObject({ busy: true, confirming: false });
    s = run(s, { type: "removed" });
    expect(edit(s)).toMatchObject({ kind: "stock", src: "s", busy: false });
    expect(edit(run(initialPhotoState({ upload: UP }), { type: "removed" }))).toMatchObject({ kind: "none" });
  });
  it("stock → hidden → shown", () => {
    let s = run(initialPhotoState({ stock: ST }), { type: "busy" }, { type: "hidden", hidden: true });
    expect(edit(s)).toMatchObject({ kind: "none", stockLink: "show", busy: false });
    s = run(s, { type: "hidden", hidden: false });
    expect(edit(s)).toMatchObject({ kind: "stock", stockLink: "hide" });
  });
  it("a failed hide / remove leaves the state and says so", () => {
    const s = run(initialPhotoState({ stock: ST }), { type: "busy" }, { type: "opFailed", message: "Couldn't update the photo. Try again." });
    expect(edit(s)).toMatchObject({ kind: "stock", busy: false, notice: "Couldn't update the photo. Try again." });
  });
  it("progress outside an upload is ignored", () => {
    const s = initialPhotoState(null);
    expect(photoReducer(s, { type: "progress", progress: 0.5 })).toBe(s);
  });
});

describe("ADD mode", () => {
  const add = (s: PhotoState) => photoView(s, { add: true });
  it("a matched product shows read-only: no Remove, no stock link", () => {
    expect(add(initialPhotoState({ stock: ST }))).toMatchObject({ label: "STOCK IMAGE", src: "s", canRemove: false, stockLink: null, primary: "Upload your own" });
    expect(add(initialPhotoState({ upload: UP }))).toMatchObject({ label: "YOUR PHOTO", src: "u", canRemove: false, primary: "Replace" });
  });
  it("a held file shows as YOUR PHOTO with its local preview and can be dropped", () => {
    let s = run(initialPhotoState({ stock: ST }), { type: "hold", preview: "blob:9" });
    expect(add(s)).toMatchObject({ kind: "owner", label: "YOUR PHOTO", src: "blob:9", canRemove: true, primary: "Replace" });
    expect(add(s).removeConfirm).toBe("Remove your photo? The stock image will show instead.");
    s = run(s, { type: "unhold" });
    expect(add(s)).toMatchObject({ kind: "stock", src: "s" });
  });
  it("planAddPhoto uploads only once units exist and a file is held", () => {
    expect(planAddPhoto({ created: true, hasFile: true, productName: "2026 Bowman Mega" })).toEqual({ upload: true, productName: "2026 Bowman Mega" });
    expect(planAddPhoto({ created: false, hasFile: true, productName: "x" })).toEqual({ upload: false });
    expect(planAddPhoto({ created: true, hasFile: false, productName: "x" })).toEqual({ upload: false });
    expect(planAddPhoto({ created: true, hasFile: true, productName: "   " })).toEqual({ upload: false });
  });
  it("addPhotoOutcome: a failed photo keeps the units and re-opens LOT EDIT", () => {
    expect(addPhotoOutcome({ addedToast: "Added 3 units", photo: "none" })).toEqual({ toast: "Added 3 units", reopenLot: false });
    expect(addPhotoOutcome({ addedToast: "Added 3 units", photo: "saved" })).toEqual({ toast: "Added 3 units", reopenLot: false });
    expect(addPhotoOutcome({ addedToast: "Added 3 units", photo: "failed" })).toEqual({ toast: ADD_PHOTO_FAILED, reopenLot: true });
    expect(ADD_PHOTO_FAILED).toBe("Units added. Photo didn't upload.");
  });
  it("photoForName matches by product key across groups; unknown name → null", () => {
    const map: SealedPhotoMap = {
      L1: { shown: null, upload: null, stock: ST, hidden: true, productKey: "2026 bowman mega box" },
      L2: { shown: { source: "upload", ...UP }, upload: UP, stock: ST, hidden: false, productKey: "2026 bowman mega box" },
      L3: { shown: null, upload: null, stock: null, hidden: false, productKey: "other" },
    };
    expect(photoForName(map, "  2026  Bowman MEGA box ")).toEqual({ upload: UP, stock: ST });
    expect(photoForName(map, "other")).toEqual({ upload: null, stock: null });
    expect(photoForName(map, "nope")).toBeNull();
    expect(photoForName(map, "   ")).toBeNull();
  });
});

describe("shownImage", () => {
  it("upload, else stock unless hidden, else null (precedence.ts)", () => {
    expect(shownImage({ upload: UP, stock: ST, hidden: true })).toEqual({ source: "upload", ...UP });
    expect(shownImage({ upload: null, stock: ST, hidden: false })).toEqual({ source: "stock", ...ST });
    expect(shownImage({ upload: null, stock: ST, hidden: true })).toBeNull();
    expect(shownImage({ upload: null, stock: null, hidden: false })).toBeNull();
  });
});
describe("photo toasts (Daisy #58 ruling)", () => {
  it("the copy, exactly", () => {
    expect(PHOTO_SAVED).toBe("Photo saved");
    expect(PHOTO_REMOVED).toBe("Photo removed");
    expect(STOCK_HIDDEN).toBe("Stock image hidden");
    expect(STOCK_RESTORED).toBe("Stock image restored");
  });
  it("'Photo saved' is for uploads / replaces only", () => {
    expect(photoOpToast("upload")).toBe("Photo saved");
    expect(photoOpToast("remove")).toBe("Photo removed");
    expect(photoOpToast("hide")).toBe("Stock image hidden");
    expect(photoOpToast("show")).toBe("Stock image restored");
    for (const op of ["remove", "hide", "show"] as const) expect(photoOpToast(op)).not.toBe(PHOTO_SAVED);
  });
});

describe("loadSealedPhotos", () => {
  const U = "aaaaaaaa-0000-4000-8000-00000000000a";
  const KEY = "2026 bowman football mega box";
  const OTHER = "2025 donruss football hobby box";
  const row = (id: number, product_key: string, source: string, n: string) => ({
    id, product_key, source, storage_path: `${U}/sealed/${source}/${n}.webp`, thumb_path: `${U}/sealed/${source}/${n}_t.webp`, width: 1, height: 1,
  });
  it("per group: shown + upload + stock + hidden + key, ONE signing call", async () => {
    const f = fakeDb({ sealed_images: [row(1, KEY, "stock", "s"), row(2, OTHER, "upload", "u"), row(3, OTHER, "stock", "d")] });
    const m = await loadSealedPhotos(f.db, [
      { id: 1, lot_id: "L1", product_key: KEY, hide_stock_image: true },
      { id: 2, lot_id: "L1", product_key: KEY, hide_stock_image: true },
      { id: 3, lot_id: null, product_key: OTHER, hide_stock_image: false },
      { id: 4, lot_id: null, product_key: "none", hide_stock_image: false },
    ]);
    expect(m.L1).toMatchObject({ shown: null, upload: null, hidden: true, productKey: KEY, stock: { mainUrl: expect.stringContaining("s.webp") } });
    expect(m["unit-3"]).toMatchObject({ shown: { source: "upload" }, upload: { thumbUrl: expect.stringContaining("u_t.webp") }, stock: { mainUrl: expect.stringContaining("d.webp") } });
    expect(m["unit-4"]).toEqual({ shown: null, upload: null, stock: null, hidden: false, productKey: "none" });
    const signs = f.log.filter((l) => l.op === "createSignedUrls");
    expect(signs).toHaveLength(1);
    expect((signs[0].args as { paths: string[] }).paths).toHaveLength(6);
    expect(JSON.parse(JSON.stringify(m))).toEqual(m); // plain, serializable to a client component
  });
  it("no units → no reads", async () => {
    const f = fakeDb();
    expect(await loadSealedPhotos(f.db, [])).toEqual({});
    expect(f.log).toHaveLength(0);
  });
});

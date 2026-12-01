import { describe, expect, it } from "vitest";
import { BAD_TYPE_OR_SIZE, MAX_UPLOAD_BYTES } from "@/lib/card-images/constants";
import {
  MAX_JSON_BODY, inboxPath, isInboxPath, resolveUploadType, storedPaths, validateCardSide,
  validateFinalizeRequest, validateSignRequest,
} from "@/lib/card-images/validate";

const U = "aaaaaaaa-0000-0000-0000-00000000000a";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const sign = (o: Record<string, unknown>) =>
  validateSignRequest({ card_id: 104, side: "front", mime: "image/jpeg", bytes: 1000, filename: "a.jpg", ...o });

describe("sign request (type / size)", () => {
  it.each([
    ["image/jpeg", "jpg"], ["image/png", "png"], ["image/webp", "webp"], ["image/heic", "heic"], ["image/heif", "heif"],
  ])("accepts %s", (mime, ext) => {
    const r = sign({ mime });
    expect(r.ok && r.value.ext).toBe(ext);
  });

  it.each(["image/gif", "image/avif", "image/tiff", "application/pdf", "text/html"])("rejects %s with Daisy's copy (415)", (mime) => {
    expect(sign({ mime })).toEqual({ ok: false, status: 415, error: BAD_TYPE_OR_SIZE });
  });

  it("an empty type (iPhone) falls back to the extension", () => {
    const r = sign({ mime: "", filename: "IMG_0001.HEIC" });
    expect(r.ok && r.value).toMatchObject({ mime: "image/heic", ext: "heic" });
    expect(sign({ mime: "", filename: "notes.txt" }).ok).toBe(false);
    expect(resolveUploadType("application/octet-stream", "x.webp")).toEqual({ mime: "image/webp", ext: "webp" });
  });

  it("15 MB exactly is allowed; one byte over is refused (413)", () => {
    expect(sign({ bytes: MAX_UPLOAD_BYTES }).ok).toBe(true);
    expect(sign({ bytes: MAX_UPLOAD_BYTES + 1 })).toEqual({ ok: false, status: 413, error: BAD_TYPE_OR_SIZE });
  });

  it("rejects bad card_id, side and bytes", () => {
    expect(sign({ card_id: "104" }).ok).toBe(false);
    expect(sign({ card_id: 0 }).ok).toBe(false);
    expect(sign({ side: "left" }).ok).toBe(false);
    expect(sign({ bytes: 0 }).ok).toBe(false);
    expect(sign({ bytes: 1.5 }).ok).toBe(false);
    expect(validateSignRequest(null).ok).toBe(false);
  });

  it("the JSON body cap is far below any photo (no file ever goes through a request body)", () => {
    expect(MAX_JSON_BODY).toBeLessThanOrEqual(4096);
  });
});

describe("paths", () => {
  it("inbox path is <user>/cards/<card>/<side>/inbox/<uuid>.<ext>", () => {
    expect(inboxPath(U, 104, "back", UUID, "heic")).toBe(`${U}/cards/104/back/inbox/${UUID}.heic`);
  });

  it("isInboxPath accepts only this user's, card's and side's inbox", () => {
    const p = inboxPath(U, 104, "front", UUID, "jpg");
    expect(isInboxPath(p, U, 104, "front")).toBe(true);
    expect(isInboxPath(p, U, 104, "back")).toBe(false);
    expect(isInboxPath(p, U, 105, "front")).toBe(false);
    expect(isInboxPath(p, "bbbbbbbb-0000-0000-0000-00000000000b", 104, "front")).toBe(false);
    expect(isInboxPath(`${U}/cards/104/front/inbox/../../../buying/11.webp`, U, 104, "front")).toBe(false);
    expect(isInboxPath(`${U}/cards/104/front/inbox/${UUID}.gif`, U, 104, "front")).toBe(false);
  });

  it("stored paths sit next to each other; PSA gets a prefix", () => {
    expect(storedPaths(U, 104, "front", UUID, "jpg")).toEqual({
      storage_path: `${U}/cards/104/front/${UUID}.jpg`,
      thumb_path: `${U}/cards/104/front/${UUID}_thumb.webp`,
      preview_path: `${U}/cards/104/front/${UUID}_preview.webp`,
      ebay_path: `${U}/cards/104/front/${UUID}_ebay.jpg`,
    });
    expect(storedPaths(U, 104, "front", UUID, "png", "psa-").storage_path).toBe(`${U}/cards/104/front/psa-${UUID}.png`);
  });

  it("finalize request must name this card/side's inbox", () => {
    const ok = validateFinalizeRequest({ card_id: 104, side: "front", inbox_path: inboxPath(U, 104, "front", UUID, "jpg") }, U);
    expect(ok.ok).toBe(true);
    const bad = validateFinalizeRequest({ card_id: 104, side: "front", inbox_path: `${U}/buying/11.webp` }, U);
    expect(bad.ok).toBe(false);
  });

  it("remove needs a side; swap does not", () => {
    expect(validateCardSide({ card_id: 1 }, true).ok).toBe(false);
    expect(validateCardSide({ card_id: 1 }, false).ok).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { BAD_TYPE_OR_SIZE, MAX_UPLOAD_BYTES } from "@/lib/sealed-images/constants";
import {
  checkImageBytes, incomingPath, isIncomingPath, sniffImageType, storedPaths, validateFinalizeRequest, validateRemoveRequest,
} from "@/lib/sealed-images/validate";
import { heicHeader, makeImage } from "./fixtures";

const U = "aaaaaaaa-0000-4000-8000-00000000000a";
const ID = "11111111-1111-4111-8111-111111111111";

describe("magic bytes", () => {
  it("JPEG / PNG / WEBP / HEIC by content", async () => {
    expect(sniffImageType(await makeImage("jpeg"))).toBe("jpeg");
    expect(sniffImageType(await makeImage("png"))).toBe("png");
    expect(sniffImageType(await makeImage("webp"))).toBe("webp");
    expect(sniffImageType(heicHeader())).toBe("heic");
  });
  it("rejects GIF, AVIF, PDF, text", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(sniffImageType(enc("GIF89a......"))).toBeNull();
    expect(sniffImageType(enc("%PDF-1.7 ...."))).toBeNull();
    expect(sniffImageType(enc("hello world, not an image"))).toBeNull();
    const avif = new Uint8Array(32);
    avif.set([0, 0, 0, 28], 0);
    avif.set(enc("ftypavif\0\0\0\0mif1avif"), 4);
    expect(sniffImageType(avif)).toBeNull();
    const mif1Avif = new Uint8Array(32);
    mif1Avif.set([0, 0, 0, 24], 0);
    mif1Avif.set(enc("ftypmif1\0\0\0\0mif1avif"), 4);
    expect(sniffImageType(mif1Avif)).toBeNull();
  });
  it("the extension is never consulted: PNG bytes named .jpg are png; text named .jpg is refused", async () => {
    // There is no filename parameter at all; this pins that by construction.
    expect(checkImageBytes(await makeImage("png"))).toEqual({ ok: true, type: "png" });
    expect(checkImageBytes(new TextEncoder().encode("I am IMG_0001.jpg"))).toMatchObject({ ok: false, code: "bad_type", error: BAD_TYPE_OR_SIZE });
  });
  it("size: empty and over 15 MiB are refused", async () => {
    expect(checkImageBytes(new Uint8Array(0))).toMatchObject({ ok: false, code: "bad_type" });
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    big.set([0xff, 0xd8, 0xff]);
    expect(checkImageBytes(big)).toMatchObject({ ok: false, code: "too_large" });
    const edge = new Uint8Array(MAX_UPLOAD_BYTES);
    edge.set([0xff, 0xd8, 0xff]);
    expect(checkImageBytes(edge)).toEqual({ ok: true, type: "jpeg" });
  });
});

describe("paths", () => {
  it("incoming is <uid>/sealed/incoming/<uuid>, nothing else", () => {
    expect(incomingPath(U, ID)).toBe(`${U}/sealed/incoming/${ID}`);
    expect(isIncomingPath(incomingPath(U, ID), U)).toBe(true);
    expect(isIncomingPath(incomingPath(U, ID), "bbbbbbbb-0000-4000-8000-00000000000b")).toBe(false);
    expect(isIncomingPath(`${U}/sealed/incoming/${ID}.jpg`, U)).toBe(false);
    expect(isIncomingPath(`${U}/sealed/incoming/../upload/${ID}`, U)).toBe(false);
    expect(isIncomingPath(`${U}/sealed/upload/${ID}`, U)).toBe(false);
  });
  it("stored paths sit under <uid>/sealed/<source>/", () => {
    expect(storedPaths(U, "stock", ID)).toEqual({ storage_path: `${U}/sealed/stock/${ID}.webp`, thumb_path: `${U}/sealed/stock/${ID}_t.webp` });
  });
});

describe("request bodies", () => {
  it("finalize normalizes productName to the key; productKey wins", () => {
    const r = validateFinalizeRequest({ incomingPath: incomingPath(U, ID), productName: "  2026 Bowman  Mega " }, U);
    expect(r).toEqual({ ok: true, value: { incomingPath: incomingPath(U, ID), productKey: "2026 bowman mega", filename: null } });
    const k = validateFinalizeRequest({ incomingPath: incomingPath(U, ID), productKey: "a b", productName: "zzz" }, U);
    expect(k.ok && k.value.productKey).toBe("a b");
  });
  it("finalize refuses another user's path or a blank product", () => {
    expect(validateFinalizeRequest({ incomingPath: incomingPath("bbbbbbbb-0000-4000-8000-00000000000b", ID), productName: "x" }, U).ok).toBe(false);
    expect(validateFinalizeRequest({ incomingPath: incomingPath(U, ID), productName: "   " }, U).ok).toBe(false);
    expect(validateFinalizeRequest(null, U).ok).toBe(false);
  });
  it("remove needs a product", () => {
    expect(validateRemoveRequest({ productName: "Prizm  Box" })).toEqual({ ok: true, value: { productKey: "prizm box" } });
    expect(validateRemoveRequest({}).ok).toBe(false);
  });
});

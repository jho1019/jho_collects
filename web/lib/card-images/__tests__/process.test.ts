import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { sniffImageType, stripJpegMetadata } from "@/lib/card-images/bytes";
import { MAX_UPLOAD_BYTES } from "@/lib/card-images/constants";
import { ImageRejected, processImage } from "@/lib/card-images/process";
import { heicHeader, makeImage } from "./fixtures";

const rejectCode = async (p: Promise<unknown>) => {
  try { await p; return "resolved"; } catch (e) { return e instanceof ImageRejected ? e.code : `other: ${String(e)}`; }
};
const raw = async (b: Uint8Array) => sharp(b).raw().toBuffer();

describe("magic bytes", () => {
  it("identifies JPEG / PNG / WEBP / HEIC by content, not name", async () => {
    expect(sniffImageType(await makeImage("jpeg"))).toBe("jpeg");
    expect(sniffImageType(await makeImage("png"))).toBe("png");
    expect(sniffImageType(await makeImage("webp"))).toBe("webp");
    expect(sniffImageType(heicHeader())).toBe("heic");
  });

  it("rejects GIF, AVIF, text and an HTML file named .jpg", async () => {
    const gif = new Uint8Array(await sharp({ create: { width: 600, height: 600, channels: 3, background: "red" } }).gif().toBuffer());
    expect(sniffImageType(gif)).toBeNull();
    const avif = heicHeader();
    avif.set(new TextEncoder().encode("avif"), 8);
    expect(sniffImageType(avif)).toBeNull();
    expect(sniffImageType(new TextEncoder().encode("<html>hello</html>"))).toBeNull();
  });
});

describe("processImage validation", () => {
  it("bad type -> bad_type (nothing decoded)", async () => {
    expect(await rejectCode(processImage(new TextEncoder().encode("GIF89a........")))).toBe("bad_type");
    expect(await rejectCode(processImage(new Uint8Array(0)))).toBe("bad_type");
  });

  it("over 15 MB -> too_large, before any decoding", async () => {
    const big = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    big.set([0xff, 0xd8, 0xff]);
    expect(await rejectCode(processImage(big))).toBe("too_large");
  });

  it("longest side under 500 px -> too_small", async () => {
    expect(await rejectCode(processImage(await makeImage("jpeg", { width: 300, height: 499 })))).toBe("too_small");
    expect((await processImage(await makeImage("jpeg", { width: 300, height: 500 }))).height).toBe(500);
  });

  it("a truncated JPEG -> unreadable", async () => {
    const j = await makeImage("jpeg");
    expect(await rejectCode(processImage(j.subarray(0, 200)))).toBe("unreadable");
  });
});

describe("originals are stored as uploaded, minus metadata", () => {
  it.each(["jpeg", "png", "webp"] as const)("%s: GPS/EXIF stripped, pixels byte-identical, not recoded", async (kind) => {
    const input = await makeImage(kind, { exif: true });
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const out = await processImage(input);
    expect(out.recoded).toBe(false);
    expect(out.mime).toBe(`image/${kind}`);
    expect((await sharp(out.original).metadata()).exif).toBeUndefined();
    expect(Buffer.from(out.original).includes(Buffer.from("GPS"))).toBe(false);
    expect((await raw(out.original)).equals(await raw(input))).toBe(true);
    expect(out.original.length).toBeLessThan(input.length);
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a JPEG with no metadata is kept byte-for-byte", async () => {
    const input = stripJpegMetadata(await makeImage("jpeg"));
    const out = await processImage(input);
    expect(Buffer.from(out.original).equals(Buffer.from(input))).toBe(true);
  });

  it("EXIF orientation 6 is baked in (dimensions swap) and no EXIF remains", async () => {
    const input = await makeImage("jpeg", { width: 1000, height: 700, orientation: 6, exif: true });
    const out = await processImage(input);
    expect(out.recoded).toBe(true);
    expect([out.width, out.height]).toEqual([700, 1000]);
    const m = await sharp(out.original).metadata();
    expect(m.exif).toBeUndefined();
    expect(m.orientation ?? 1).toBe(1);
  });
});

describe("derivatives", () => {
  it("thumb fits 224x314 and preview 480x672, both WebP", async () => {
    const out = await processImage(await makeImage("jpeg", { width: 1500, height: 2100 }));
    const t = await sharp(out.thumb).metadata();
    const p = await sharp(out.preview).metadata();
    expect([t.format, t.width, t.height]).toEqual(["webp", 224, 314]);
    expect([p.format, p.width, p.height]).toEqual(["webp", 480, 672]);
    expect(out.ebay).toBeNull();
  });

  it("never upscales a small original", async () => {
    const out = await processImage(await makeImage("png", { width: 400, height: 560 }));
    const p = await sharp(out.preview).metadata();
    expect([p.width, p.height]).toEqual([400, 560]);
  });

  it("writes an eBay JPEG only when width + height > 15000", async () => {
    const out = await processImage(await makeImage("jpeg", { width: 9000, height: 6100 }));
    expect(out.ebay).not.toBeNull();
    const e = await sharp(out.ebay!).metadata();
    expect(e.format).toBe("jpeg");
    expect(e.width! + e.height!).toBeLessThanOrEqual(15000);
    expect(Math.max(e.width!, e.height!)).toBeGreaterThanOrEqual(1600);
  }, 30_000);
});

describe("HEIC", () => {
  it("is decoded (libheif) and stored as JPEG q92, never as HEIC", async () => {
    const pixels = await sharp({ create: { width: 800, height: 1120, channels: 4, background: { r: 10, g: 200, b: 90, alpha: 1 } } })
      .raw().toBuffer();
    const decodeHeic = vi.fn(async () => ({ width: 800, height: 1120, data: new Uint8Array(pixels) }));
    const out = await processImage(heicHeader(), { decodeHeic });
    expect(decodeHeic).toHaveBeenCalledOnce();
    expect([out.mime, out.ext, out.recoded, out.width, out.height]).toEqual(["image/jpeg", "jpg", true, 800, 1120]);
    expect((await sharp(out.original).metadata()).format).toBe("jpeg");
  });

  it("an undecodable HEIC -> unreadable", async () => {
    const decodeHeic = vi.fn(async () => { throw new Error("libheif: bad"); });
    expect(await rejectCode(processImage(heicHeader(), { decodeHeic }))).toBe("unreadable");
  });
});

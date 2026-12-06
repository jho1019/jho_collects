import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { ImageRejected, processSealedImage } from "@/lib/sealed-images/process";
import { heicHeader, makeImage } from "./fixtures";

const long = (e: { width: number; height: number }) => Math.max(e.width, e.height);

describe("processSealedImage", () => {
  it("portrait: main fits 600 long edge, thumb 96, both webp", async () => {
    const r = await processSealedImage(await makeImage("jpeg", { width: 1200, height: 1600 }));
    expect(r.main).toMatchObject({ width: 450, height: 600 });
    expect(r.thumb).toMatchObject({ width: 72, height: 96 });
    expect((await sharp(r.main.bytes).metadata()).format).toBe("webp");
    expect((await sharp(r.thumb.bytes).metadata()).format).toBe("webp");
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.main.bytes.length).toBeLessThan(100_000);
  });

  it("landscape and oversized PNG", async () => {
    const r = await processSealedImage(await makeImage("png", { width: 4000, height: 2000 }));
    expect(r.main).toMatchObject({ width: 600, height: 300 });
    expect(r.thumb).toMatchObject({ width: 96, height: 48 });
  });

  it("never upscales: a 300 px source stays 300", async () => {
    const r = await processSealedImage(await makeImage("webp", { width: 300, height: 240 }));
    expect(r.main).toMatchObject({ width: 300, height: 240 });
    expect(long(r.thumb)).toBe(96);
  });

  it("tiny (< 200 px long side) is refused", async () => {
    await expect(processSealedImage(await makeImage("png", { width: 150, height: 120 }))).rejects.toMatchObject({ code: "too_small" });
  });

  it("EXIF-rotated (orientation 6) is baked: a 400x300 stored image comes out 300 wide x 400 tall", async () => {
    const r = await processSealedImage(await makeImage("jpeg", { width: 400, height: 300, orientation: 6 }));
    expect(r.main).toMatchObject({ width: 300, height: 400 });
    expect(r.source).toMatchObject({ width: 300, height: 400 });
    const m = await sharp(r.main.bytes).metadata();
    expect(m.orientation).toBeUndefined();
  });

  it("metadata (EXIF incl. GPS, ICC, XMP) is stripped", async () => {
    const r = await processSealedImage(await makeImage("jpeg", { exif: true }));
    for (const b of [r.main.bytes, r.thumb.bytes]) {
      const m = await sharp(b).metadata();
      expect(m.exif).toBeUndefined();
      expect(m.xmp).toBeUndefined();
      expect(m.icc).toBeUndefined();
      expect(Buffer.from(b).includes(Buffer.from("iPhone"))).toBe(false);
    }
  });

  it("HEIC goes through the decoder to raw RGBA", async () => {
    const w = 640, h = 480;
    const data = new Uint8ClampedArray(w * h * 4).fill(180);
    const r = await processSealedImage(heicHeader(), { decodeHeic: async () => ({ width: w, height: h, data }) });
    expect(r.main).toMatchObject({ width: 600, height: 450 });
    expect(r.source.type).toBe("heic");
  });

  it("bad type / oversized / garbage", async () => {
    await expect(processSealedImage(new TextEncoder().encode("GIF89a nope"))).rejects.toBeInstanceOf(ImageRejected);
    await expect(processSealedImage(await makeImage("jpeg"), { maxBytes: 10 })).rejects.toMatchObject({ code: "too_large" });
    const fake = new Uint8Array(64);
    fake.set([0xff, 0xd8, 0xff, 0xe0]);
    await expect(processSealedImage(fake)).rejects.toMatchObject({ code: "unreadable" });
  });
});

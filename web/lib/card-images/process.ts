// Turn uploaded bytes into what card_images stores: a metadata-free
// original plus a 224 px thumb, a 480 px preview and, only when needed, an
// eBay-sized JPEG. Shared by the upload finalize route and the PSA pull.
//
// - Type comes from magic bytes, never Content-Type.
// - HEIC/HEIF is decoded with libheif (wasm, via heic-decode) because the
//   sharp build on Vercel has no HEVC decoder, then encoded as JPEG q92.
// - JPEG / PNG / WEBP with no EXIF rotation are stored byte-for-byte except
//   for dropped metadata segments (EXIF incl. GPS, XMP, comments) — never
//   recompressed. Only an EXIF orientation other than 1 forces a re-encode,
//   because baking the rotation needs decoded pixels (JPEG q95, WEBP q95,
//   PNG lossless).
// - Longest side under 500 px is refused (eBay's listing minimum).

import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  EBAY_MAX_BYTES, EBAY_MAX_DIM_SUM, HEIC_JPEG_QUALITY, MAX_UPLOAD_BYTES, MIN_LONG_SIDE, PREVIEW_BOX, THUMB_BOX,
} from "./constants";
import { MalformedImage, SNIFFED_EXT, SNIFFED_MIME, sniffImageType, stripMetadata, type SniffedType } from "./bytes";

export type HeicDecoder = (input: Uint8Array) => Promise<{ width: number; height: number; data: Uint8Array | Uint8ClampedArray }>;

export type RejectCode = "bad_type" | "too_large" | "too_small" | "unreadable";

/** A file the user must fix (wrong type, too big / small). Not retryable. */
export class ImageRejected extends Error {
  constructor(public code: RejectCode, message: string) {
    super(message);
  }
}

export type ProcessedImage = {
  original: Uint8Array;
  mime: string;
  ext: string;
  width: number;
  height: number;
  sha256: string;
  /** true if the original's pixels were re-encoded (HEIC, or EXIF rotation). */
  recoded: boolean;
  thumb: Uint8Array;
  preview: Uint8Array;
  /** Set only when the original is over eBay's 12 MB / 15000 px-sum limits. */
  ebay: Uint8Array | null;
};

// Loaded lazily: libheif's wasm is only paid for when a HEIC arrives.
async function defaultHeicDecoder(input: Uint8Array) {
  const { default: decode } = await import("heic-decode");
  return decode({ buffer: input });
}

const u8 = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export async function processImage(
  input: Uint8Array,
  opts: { maxBytes?: number; decodeHeic?: HeicDecoder } = {},
): Promise<ProcessedImage> {
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  if (input.length === 0) throw new ImageRejected("bad_type", "The file is empty.");
  if (input.length > maxBytes) throw new ImageRejected("too_large", "File is over 15 MB.");

  const type = sniffImageType(input);
  if (!type) throw new ImageRejected("bad_type", "Not a JPG, PNG, HEIC or WEBP file.");

  let original: Uint8Array;
  let kind: Exclude<SniffedType, "heic">;
  let recoded = false;

  try {
    if (type === "heic") {
      const img = await (opts.decodeHeic ?? defaultHeicDecoder)(input);
      original = u8(await sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), {
        raw: { width: img.width, height: img.height, channels: 4 },
      }).jpeg({ quality: HEIC_JPEG_QUALITY }).toBuffer());
      kind = "jpeg";
      recoded = true;
    } else {
      kind = type;
      const meta = await sharp(input).metadata();
      if ((meta.orientation ?? 1) !== 1) {
        // Bake the rotation. sharp drops all metadata on output by default.
        const s = sharp(input).rotate();
        original = u8(await (kind === "jpeg" ? s.jpeg({ quality: 95 })
          : kind === "png" ? s.png()
          : s.webp({ quality: 95 })).toBuffer());
        recoded = true;
      } else {
        original = stripMetadata(input, kind);
      }
    }
  } catch (e) {
    if (e instanceof ImageRejected) throw e;
    throw new ImageRejected("unreadable", e instanceof MalformedImage ? e.message : "The image could not be read.");
  }

  let width: number, height: number;
  try {
    const m = await sharp(original).metadata();
    width = m.width ?? 0;
    height = m.height ?? 0;
  } catch {
    throw new ImageRejected("unreadable", "The image could not be read.");
  }
  if (Math.max(width, height) < MIN_LONG_SIDE) {
    throw new ImageRejected("too_small", `Image is ${width}×${height}; the longest side must be at least ${MIN_LONG_SIDE} px.`);
  }

  const derive = (box: { width: number; height: number }, quality: number) =>
    sharp(original).resize({ ...box, fit: "inside", withoutEnlargement: true }).webp({ quality }).toBuffer().then(u8);
  const [thumb, preview] = await Promise.all([derive(THUMB_BOX, 80), derive(PREVIEW_BOX, 82)]);

  const ebay = original.length > EBAY_MAX_BYTES || width + height > EBAY_MAX_DIM_SUM
    ? await ebayDerivative(original, width, height)
    : null;

  return {
    original,
    mime: SNIFFED_MIME[kind],
    ext: SNIFFED_EXT[kind],
    width,
    height,
    sha256: createHash("sha256").update(original).digest("hex"),
    recoded,
    thumb,
    preview,
    ebay,
  };
}

/** JPEG q90 within eBay's limits; shrinks (keeping ≥1600 px long side when
 *  the source has it) and steps quality down only if it must. */
async function ebayDerivative(original: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  let scale = Math.min(1, (EBAY_MAX_DIM_SUM - 1) / (width + height));
  for (let attempt = 0; attempt < 6; attempt++) {
    for (const quality of [90, 85, 80]) {
      const out = await sharp(original)
        .resize({ width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), fit: "fill" })
        .jpeg({ quality })
        .toBuffer();
      if (out.length <= EBAY_MAX_BYTES) return u8(out);
    }
    const longSide = Math.max(width, height) * scale;
    if (longSide * 0.8 < 1600) scale = Math.min(scale, 1600 / Math.max(width, height));
    else scale *= 0.8;
  }
  throw new ImageRejected("too_large", "Could not fit the image under eBay's 12 MB limit.");
}

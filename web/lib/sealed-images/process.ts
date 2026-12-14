// Turn an image file into what sealed_images stores: a main WebP (long edge
// <= 600 px) and a 96 px thumb, both q80, never upscaled, no metadata. Used
// by the finalize route (owner upload) and the stock seed script.
//
// - Type comes from magic bytes (validate.ts), never the extension.
// - EXIF orientation is baked into the pixels (sharp .rotate()), then all
//   metadata is dropped (sharp writes none unless asked).
// - HEIC/HEIF is decoded with libheif (wasm, via heic-decode) to raw RGBA,
//   because the sharp build on Vercel has no HEVC decoder.
// Duplicates PR #55's lib/card-images/process.ts approach (see
// docs/DECISIONS.md: unify after #55 merges). Server only (sharp).

import { createHash } from "node:crypto";
import sharp, { type Sharp } from "sharp";
import { MAIN_LONG_EDGE, MAX_UPLOAD_BYTES, MIN_LONG_SIDE, THUMB_LONG_EDGE, WEBP_QUALITY } from "./constants";
import { checkImageBytes } from "./validate";

export type HeicDecoder = (input: Uint8Array) => Promise<{ width: number; height: number; data: Uint8Array | Uint8ClampedArray }>;

export type RejectCode = "bad_type" | "too_large" | "too_small" | "unreadable";

/** A file the user must fix. Not retryable. */
export class ImageRejected extends Error {
  constructor(
    public code: RejectCode,
    message: string,
  ) {
    super(message);
  }
}

export type Encoded = { bytes: Uint8Array; width: number; height: number };

export type ProcessedSealedImage = {
  main: Encoded;
  thumb: Encoded;
  /** Lowercase hex SHA-256 of main.bytes. */
  sha256: string;
  /** Oriented source dimensions. */
  source: { width: number; height: number; type: string };
};

// Loaded lazily: libheif's wasm is only paid for when a HEIC arrives.
async function defaultHeicDecoder(input: Uint8Array) {
  const { default: decode } = await import("heic-decode");
  return decode({ buffer: input });
}

const u8 = (b: Buffer) => new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

export async function processSealedImage(
  input: Uint8Array,
  opts: { maxBytes?: number; decodeHeic?: HeicDecoder } = {},
): Promise<ProcessedSealedImage> {
  const check = checkImageBytes(input, opts.maxBytes ?? MAX_UPLOAD_BYTES);
  if (!check.ok) throw new ImageRejected(check.code, check.error);

  let base: Sharp;
  let width: number;
  let height: number;
  try {
    if (check.type === "heic") {
      const img = await (opts.decodeHeic ?? defaultHeicDecoder)(input);
      base = sharp(Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength), {
        raw: { width: img.width, height: img.height, channels: 4 },
      });
      width = img.width;
      height = img.height;
    } else {
      const meta = await sharp(input).metadata();
      const swap = (meta.orientation ?? 1) >= 5;
      width = (swap ? meta.height : meta.width) ?? 0;
      height = (swap ? meta.width : meta.height) ?? 0;
      base = sharp(input).rotate(); // bake EXIF orientation
    }
  } catch (e) {
    if (e instanceof ImageRejected) throw e;
    throw new ImageRejected("unreadable", "The image could not be read.");
  }
  if (Math.max(width, height) < MIN_LONG_SIDE) {
    throw new ImageRejected("too_small", `Image is ${width}×${height}; the longest side must be at least ${MIN_LONG_SIDE} px.`);
  }

  const encode = async (edge: number): Promise<Encoded> => {
    const { data, info } = await base
      .clone()
      .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .webp({ quality: WEBP_QUALITY })
      .toBuffer({ resolveWithObject: true });
    return { bytes: u8(data), width: info.width, height: info.height };
  };

  let main: Encoded, thumb: Encoded;
  try {
    [main, thumb] = await Promise.all([encode(MAIN_LONG_EDGE), encode(THUMB_LONG_EDGE)]);
  } catch {
    throw new ImageRejected("unreadable", "The image could not be read.");
  }
  return {
    main,
    thumb,
    sha256: createHash("sha256").update(main.bytes).digest("hex"),
    source: { width, height, type: check.type },
  };
}

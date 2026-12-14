// Card photos (schema/033) — shared constants and row types. Pure: no I/O,
// safe to import from client components. See docs/card-images.md.

export const BUCKET = "card-images";

/** Intake cap, same as the bucket's file_size_limit (033) and Daisy's spec. */
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** eBay Media API createImageFromFile limits (error 190201 / 190202). */
export const EBAY_MAX_BYTES = 12 * 1000 * 1000;
export const EBAY_MAX_DIM_SUM = 15_000;

/** eBay's listing minimum; anything smaller is refused at finalize. */
export const MIN_LONG_SIDE = 500;

/** Derivatives fit inside a 5:7 box, never upscaled. */
export const THUMB_BOX = { width: 224, height: 314 } as const;
export const PREVIEW_BOX = { width: 480, height: 672 } as const;

/** HEIC/HEIF is recoded to JPEG at this quality (Daisy). */
export const HEIC_JPEG_QUALITY = 92;

/** Signed read URLs last one hour, as /buying and /releases. */
export const SIGNED_URL_TTL = 3600;

export const SIDES = ["front", "back"] as const;
export type Side = (typeof SIDES)[number];
export type ImageSource = "upload" | "psa";

/** Types the browser may declare at sign time. */
export const UPLOAD_MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/pjpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/heic-sequence": "heic",
  "image/heif-sequence": "heif",
};

/** iPhones sometimes send an empty type; fall back to the file extension. */
export const UPLOAD_EXT_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
};

export const BAD_TYPE_OR_SIZE = "Use JPG, PNG, HEIC or WEBP under 15 MB";

/** One card_images row as the app reads it. */
export type CardImageRow = {
  id?: number;
  card_id: number;
  side: Side;
  source: ImageSource;
  storage_path: string;
  thumb_path: string | null;
  preview_path: string | null;
  ebay_path: string | null;
  width: number;
  height: number;
  bytes: number;
  mime: string;
  sha256: string;
};

export const CARD_IMAGE_COLUMNS =
  "id, card_id, side, source, storage_path, thumb_path, preview_path, ebay_path, width, height, bytes, mime, sha256";

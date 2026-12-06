// Sealed product photos (schema/034) — shared constants and row types. Pure:
// no I/O, safe to import from client components. See docs/sealed-products.md
// "Photos".

export const BUCKET = "sealed-images";

/** Intake cap for the raw original, same as the bucket's file_size_limit (034). */
export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

/** Smallest acceptable source: the longest side must reach this. */
export const MIN_LONG_SIDE = 200;

/** Main image: long edge at most this, never upscaled. */
export const MAIN_LONG_EDGE = 600;
/** Thumb: long edge this (or the source's, if smaller — never upscaled). */
export const THUMB_LONG_EDGE = 96;
export const WEBP_QUALITY = 80;
export const STORED_MIME = "image/webp";

/** Signed read URLs last one hour, as /buying, /releases and card photos. */
export const SIGNED_URL_TTL = 3600;

export const SOURCES = ["upload", "stock"] as const;
export type SealedImageSource = (typeof SOURCES)[number];

export const BAD_TYPE_OR_SIZE = "Use JPG, PNG, HEIC or WEBP under 15 MB";

/** One sealed_images row as the app reads it. */
export type SealedImageRow = {
  id: number;
  product_key: string;
  source: SealedImageSource;
  storage_path: string;
  thumb_path: string;
  width: number;
  height: number;
};

export const SEALED_IMAGE_COLUMNS = "id, product_key, source, storage_path, thumb_path, width, height";

/** What the Sealed tab shows for one group: signed URLs, 1 h. */
export type DisplayImage = { source: SealedImageSource; thumbUrl: string; mainUrl: string };

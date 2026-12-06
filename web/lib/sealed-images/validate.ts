// Byte sniffing, size checks, storage paths and request validation for
// sealed product photos. Pure (no sharp, no I/O).
//
// The type comes from magic bytes only: the file extension and the
// browser's Content-Type are never trusted. The sniffer duplicates PR #55's
// lib/card-images/bytes.ts sniffImageType (see docs/DECISIONS.md: unify
// after #55 merges).

import { BAD_TYPE_OR_SIZE, MAX_UPLOAD_BYTES, type SealedImageSource } from "./constants";
import { sealedProductKey } from "./key";

export type SniffedType = "jpeg" | "png" | "webp" | "heic";

const ascii = (b: Uint8Array, at: number, len: number) => String.fromCharCode(...b.subarray(at, at + len));

// ISO-BMFF brands that are HEVC-coded HEIF (what iPhones write). AVIF is
// deliberately not accepted.
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]);

/** Identify the file by its bytes. null = not JPEG / PNG / WEBP / HEIC. */
export function sniffImageType(b: Uint8Array): SniffedType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") {
    const major = ascii(b, 8, 4);
    if (major === "avif" || major === "avis") return null;
    if (HEIC_BRANDS.has(major) && major !== "mif1" && major !== "msf1") return "heic";
    // mif1 / msf1 list their real codec in the compatible brands.
    const boxLen = ((b[0] << 24) >>> 0) + (b[1] << 16) + (b[2] << 8) + b[3];
    for (let i = 16; i + 4 <= Math.min(boxLen, b.length); i += 4) {
      const brand = ascii(b, i, 4);
      if (brand === "heic" || brand === "heix" || brand === "hevc" || brand === "hevx") return "heic";
    }
  }
  return null;
}

export type ByteCheck = { ok: true; type: SniffedType } | { ok: false; code: "bad_type" | "too_large"; error: string };

/** Size + magic bytes. Dimensions are checked after decoding (process.ts). */
export function checkImageBytes(b: Uint8Array, maxBytes = MAX_UPLOAD_BYTES): ByteCheck {
  if (b.length === 0) return { ok: false, code: "bad_type", error: "The file is empty." };
  if (b.length > maxBytes) return { ok: false, code: "too_large", error: BAD_TYPE_OR_SIZE };
  const type = sniffImageType(b);
  return type ? { ok: true, type } : { ok: false, code: "bad_type", error: BAD_TYPE_OR_SIZE };
}

// ------------------------------------------------------------------- paths
// <user_id>/sealed/incoming/<uuid>          raw browser upload, deleted by finalize
// <user_id>/sealed/<source>/<uuid>.webp     main
// <user_id>/sealed/<source>/<uuid>_t.webp   thumb
// The first segment is the owner: the bucket's policies key off it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isUuid = (s: string) => UUID.test(s);

export function incomingPath(userId: string, uuid: string): string {
  return `${userId}/sealed/incoming/${uuid}`;
}

export function isIncomingPath(path: string, userId: string): boolean {
  const prefix = `${userId}/sealed/incoming/`;
  return path.startsWith(prefix) && isUuid(path.slice(prefix.length));
}

export type StoredPaths = { storage_path: string; thumb_path: string };

export function storedPaths(userId: string, source: SealedImageSource, uuid: string): StoredPaths {
  const base = `${userId}/sealed/${source}/${uuid}`;
  return { storage_path: `${base}.webp`, thumb_path: `${base}_t.webp` };
}

// ---------------------------------------------------------------- requests
export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const bad = (error: string, status = 400): { ok: false; status: number; error: string } => ({ ok: false, status, error });

/** JSON bodies are tiny; anything bigger is not a sign/finalize/remove request. */
export const MAX_JSON_BODY = 4096;

/** productKey wins over productName; either is normalized with sealedProductKey. */
function productKeyOf(b: Record<string, unknown>): string | null {
  const raw = typeof b.productKey === "string" ? b.productKey : typeof b.productName === "string" ? b.productName : null;
  if (raw == null || raw.length > 200) return null;
  const k = sealedProductKey(raw);
  return k === "" ? null : k;
}

export type FinalizeRequest = { incomingPath: string; productKey: string; filename: string | null };

export function validateFinalizeRequest(body: unknown, userId: string): Result<FinalizeRequest> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("Expected a JSON object.");
  const b = body as Record<string, unknown>;
  if (typeof b.incomingPath !== "string" || !isIncomingPath(b.incomingPath, userId)) {
    return bad("incomingPath is not your upload folder.");
  }
  const productKey = productKeyOf(b);
  if (!productKey) return bad("productName or productKey is required.");
  const filename = typeof b.filename === "string" ? b.filename.slice(0, 255) : null;
  return { ok: true, value: { incomingPath: b.incomingPath, productKey, filename } };
}

export function validateRemoveRequest(body: unknown): Result<{ productKey: string }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("Expected a JSON object.");
  const productKey = productKeyOf(body as Record<string, unknown>);
  return productKey ? { ok: true, value: { productKey } } : bad("productName or productKey is required.");
}

// Request validation and storage paths for card photos. Pure (no I/O), so
// the sign route, finalize and the tests all share one definition.

import {
  BAD_TYPE_OR_SIZE, MAX_UPLOAD_BYTES, SIDES, UPLOAD_EXT_MIME, UPLOAD_MIME_EXT, type Side,
} from "./constants";

export type Result<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const bad = (error: string, status = 400): { ok: false; status: number; error: string } => ({ ok: false, status, error });

/** JSON bodies are tiny; anything bigger is not a sign/finalize request. */
export const MAX_JSON_BODY = 4096;

export type SignRequest = { card_id: number; side: Side; mime: string; ext: string; bytes: number; filename: string | null };

function cardId(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null;
}
function side(v: unknown): Side | null {
  return typeof v === "string" && (SIDES as readonly string[]).includes(v) ? (v as Side) : null;
}

/** Resolve the declared type, falling back to the file extension when the
 *  browser sent none (iPhone HEIC). Returns null for anything not allowed. */
export function resolveUploadType(mime: unknown, filename: unknown): { mime: string; ext: string } | null {
  const m = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  if (m && m !== "application/octet-stream") {
    const ext = UPLOAD_MIME_EXT[m];
    return ext ? { mime: m, ext } : null;
  }
  const name = typeof filename === "string" ? filename : "";
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  const fromExt = UPLOAD_EXT_MIME[ext];
  return fromExt ? { mime: fromExt, ext: UPLOAD_MIME_EXT[fromExt] } : null;
}

export function validateSignRequest(body: unknown): Result<SignRequest> {
  if (!body || typeof body !== "object") return bad("Expected a JSON object.");
  const b = body as Record<string, unknown>;
  const id = cardId(b.card_id);
  if (!id) return bad("card_id must be a positive integer.");
  const s = side(b.side);
  if (!s) return bad("side must be front or back.");
  const type = resolveUploadType(b.mime, b.filename);
  if (!type) return bad(BAD_TYPE_OR_SIZE, 415);
  if (typeof b.bytes !== "number" || !Number.isSafeInteger(b.bytes) || b.bytes <= 0) return bad("bytes must be a positive integer.");
  if (b.bytes > MAX_UPLOAD_BYTES) return bad(BAD_TYPE_OR_SIZE, 413);
  const filename = typeof b.filename === "string" ? b.filename.slice(0, 255) : null;
  return { ok: true, value: { card_id: id, side: s, mime: type.mime, ext: type.ext, bytes: b.bytes, filename } };
}

export type FinalizeRequest = { card_id: number; side: Side; inbox_path: string; filename: string | null };

export function validateFinalizeRequest(body: unknown, userId: string): Result<FinalizeRequest> {
  if (!body || typeof body !== "object") return bad("Expected a JSON object.");
  const b = body as Record<string, unknown>;
  const id = cardId(b.card_id);
  if (!id) return bad("card_id must be a positive integer.");
  const s = side(b.side);
  if (!s) return bad("side must be front or back.");
  if (typeof b.inbox_path !== "string" || !isInboxPath(b.inbox_path, userId, id, s)) {
    return bad("inbox_path is not this card's upload inbox.");
  }
  const filename = typeof b.filename === "string" ? b.filename.slice(0, 255) : null;
  return { ok: true, value: { card_id: id, side: s, inbox_path: b.inbox_path, filename } };
}

export function validateCardSide(body: unknown, needSide: boolean): Result<{ card_id: number; side: Side | null }> {
  if (!body || typeof body !== "object") return bad("Expected a JSON object.");
  const b = body as Record<string, unknown>;
  const id = cardId(b.card_id);
  if (!id) return bad("card_id must be a positive integer.");
  const s = side(b.side);
  if (needSide && !s) return bad("side must be front or back.");
  return { ok: true, value: { card_id: id, side: s } };
}

// ------------------------------------------------------------------- paths
// <user_id>/cards/<card_id>/<side>/inbox/<uuid>.<ext>   browser PUT target
// <user_id>/cards/<card_id>/<side>/<uuid>.<ext>         stored original
//   … <uuid>_thumb.webp, <uuid>_preview.webp, <uuid>_ebay.jpg next to it.
// The first segment is the owner: the bucket's RLS keys off it.

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export function cardFolder(userId: string, cardId: number, s: Side): string {
  return `${userId}/cards/${cardId}/${s}`;
}

export function inboxPath(userId: string, cardId: number, s: Side, uuid: string, ext: string): string {
  return `${cardFolder(userId, cardId, s)}/inbox/${uuid}.${ext}`;
}

export function isInboxPath(path: string, userId: string, cardId: number, s: Side): boolean {
  const prefix = `${cardFolder(userId, cardId, s)}/inbox/`;
  if (!path.startsWith(prefix)) return false;
  return new RegExp(`^${UUID}\\.(jpg|png|webp|heic|heif)$`).test(path.slice(prefix.length));
}

export type StoredPaths = { storage_path: string; thumb_path: string; preview_path: string; ebay_path: string };

/** Final object paths. `prefix` distinguishes PSA scans ("psa-") in listings of the folder. */
export function storedPaths(userId: string, cardId: number, s: Side, uuid: string, ext: string, prefix = ""): StoredPaths {
  const base = `${cardFolder(userId, cardId, s)}/${prefix}${uuid}`;
  return {
    storage_path: `${base}.${ext}`,
    thumb_path: `${base}_thumb.webp`,
    preview_path: `${base}_preview.webp`,
    ebay_path: `${base}_ebay.jpg`,
  };
}

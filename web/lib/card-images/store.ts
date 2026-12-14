// Card photo writes: sign an upload, finalize it, remove, swap. Each takes
// the Supabase client to use — the routes pass the signed-in user's session
// client (anon key + RLS), the PSA pull passes the service-role client. The
// browser never sees the service-role key and no file ever passes through a
// server-action body: the browser PUTs to a signed Storage URL and only JSON
// reaches these functions. See docs/card-images.md.
//
// Not imported by any client component (it pulls in sharp).

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { BAD_TYPE_OR_SIZE, BUCKET, type ImageSource, type Side } from "./constants";
import { signPaths } from "./signed";
import { ImageRejected, processImage, type HeicDecoder, type ProcessedImage } from "./process";
import { inboxPath, storedPaths, type FinalizeRequest, type SignRequest } from "./validate";

export type Outcome<T> = { ok: true; value: T } | { ok: false; status: number; error: string; code?: string };
const fail = (status: number, error: string, code?: string) => ({ ok: false as const, status, error, code });

/** The caller can see the card (RLS) — i.e. it is theirs. */
async function ownsCard(db: SupabaseClient, cardId: number): Promise<boolean> {
  const { data } = await db.from("cards").select("id").eq("id", cardId).maybeSingle();
  return !!data;
}

// ------------------------------------------------------------------- sign
export async function signUpload(
  db: SupabaseClient,
  userId: string,
  req: SignRequest,
  uuid: string = randomUUID(),
): Promise<Outcome<{ path: string; token: string; signed_url: string }>> {
  if (!(await ownsCard(db, req.card_id))) return fail(404, "Card not found.");
  const path = inboxPath(userId, req.card_id, req.side, uuid, req.ext);
  const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data) return fail(502, `Could not start the upload: ${error?.message ?? "no URL"}`);
  return { ok: true, value: { path: data.path ?? path, token: data.token, signed_url: data.signedUrl } };
}

// ------------------------------------------------------- shared write path
export type PutResult = {
  id: number;
  written: boolean;
  replaced: boolean;
  paths: { storage_path: string; thumb_path: string; preview_path: string; ebay_path: string | null };
  image: ProcessedImage;
};

/**
 * Upload the processed objects to fresh paths, then put_card_image (033).
 * On any failure the new objects are removed. On success, whatever the row
 * replaced is removed. With replace=false and an existing row, nothing is
 * changed and the new objects are removed again.
 */
export async function storeProcessed(
  db: SupabaseClient,
  o: {
    userId: string; cardId: number; side: Side; source: ImageSource; image: ProcessedImage;
    filename: string | null; replace: boolean; uuid?: string; passUserId?: boolean;
  },
): Promise<Outcome<PutResult>> {
  const img = o.image;
  const p = storedPaths(o.userId, o.cardId, o.side, o.uuid ?? randomUUID(), img.ext, o.source === "psa" ? "psa-" : "");
  const objects: [string, Uint8Array, string][] = [
    [p.storage_path, img.original, img.mime],
    [p.thumb_path, img.thumb, "image/webp"],
    [p.preview_path, img.preview, "image/webp"],
  ];
  if (img.ebay) objects.push([p.ebay_path, img.ebay, "image/jpeg"]);
  const bucket = db.storage.from(BUCKET);
  const written: string[] = [];
  const cleanup = async () => { if (written.length) await bucket.remove(written); };

  for (const [path, bytes, contentType] of objects) {
    const { error } = await bucket.upload(path, bytes, { contentType, upsert: false, cacheControl: "31536000" });
    if (error) {
      await cleanup();
      return fail(502, `Storage upload failed: ${error.message}`);
    }
    written.push(path);
  }

  const args: Record<string, unknown> = {
    p_card_id: o.cardId,
    p_side: o.side,
    p_source: o.source,
    p_storage_path: p.storage_path,
    p_thumb_path: p.thumb_path,
    p_preview_path: p.preview_path,
    p_ebay_path: img.ebay ? p.ebay_path : null,
    p_width: img.width,
    p_height: img.height,
    p_bytes: img.original.length,
    p_mime: img.mime,
    p_sha256: img.sha256,
    p_original_filename: o.filename,
    p_replace: o.replace,
  };
  if (o.passUserId) args.p_user_id = o.userId;
  const { data, error } = await db.rpc("put_card_image", args);
  const row = (Array.isArray(data) ? data[0] : data) as
    | { id: number; written: boolean; replaced: boolean; old_storage_path: string | null; old_thumb_path: string | null; old_preview_path: string | null; old_ebay_path: string | null }
    | null;
  if (error || !row) {
    await cleanup();
    return fail(500, `Could not save the photo: ${error?.message ?? "no row"}`);
  }
  if (!row.written) {
    await cleanup();
  } else {
    const old = [row.old_storage_path, row.old_thumb_path, row.old_preview_path, row.old_ebay_path]
      .filter((x): x is string => !!x && !written.includes(x));
    if (old.length) await bucket.remove(old); // best effort; a leftover is a cheap orphan
  }
  return {
    ok: true,
    value: {
      id: row.id,
      written: row.written,
      replaced: row.replaced,
      paths: { ...p, ebay_path: img.ebay ? p.ebay_path : null },
      image: img,
    },
  };
}

// --------------------------------------------------------------- finalize
export type FinalizeValue = {
  id: number;
  card_id: number;
  side: Side;
  replaced: boolean;
  width: number;
  height: number;
  bytes: number;
  mime: string;
  urls: { thumb: string | null; preview: string | null; original: string | null };
};

export async function finalizeUpload(
  db: SupabaseClient,
  userId: string,
  req: FinalizeRequest,
  opts: { decodeHeic?: HeicDecoder; uuid?: string } = {},
): Promise<Outcome<FinalizeValue>> {
  if (!(await ownsCard(db, req.card_id))) return fail(404, "Card not found.");
  const bucket = db.storage.from(BUCKET);

  const { data: blob, error: dlError } = await bucket.download(req.inbox_path);
  if (dlError || !blob) return fail(404, "Upload not found. Upload the file again.", "inbox_missing");
  const input = new Uint8Array(await blob.arrayBuffer());

  let image: ProcessedImage;
  try {
    image = await processImage(input, { decodeHeic: opts.decodeHeic });
  } catch (e) {
    if (!(e instanceof ImageRejected)) throw e;
    // The file itself is the problem: Retry cannot help, so drop the inbox.
    await bucket.remove([req.inbox_path]);
    const message = e.code === "bad_type" || e.code === "too_large" ? BAD_TYPE_OR_SIZE : e.message;
    return fail(e.code === "too_large" ? 413 : e.code === "bad_type" ? 415 : 422, message, e.code);
  }

  // Failures from here keep the inbox object so Retry can skip the PUT.
  const put = await storeProcessed(db, {
    userId, cardId: req.card_id, side: req.side, source: "upload", image,
    filename: req.filename, replace: true, uuid: opts.uuid,
  });
  if (!put.ok) return put;
  await bucket.remove([req.inbox_path]);

  const urls = await signPaths(db, [put.value.paths.thumb_path, put.value.paths.preview_path, put.value.paths.storage_path]);
  return {
    ok: true,
    value: {
      id: put.value.id,
      card_id: req.card_id,
      side: req.side,
      replaced: put.value.replaced,
      width: image.width,
      height: image.height,
      bytes: image.original.length,
      mime: image.mime,
      urls: {
        thumb: urls.get(put.value.paths.thumb_path) ?? null,
        preview: urls.get(put.value.paths.preview_path) ?? null,
        original: urls.get(put.value.paths.storage_path) ?? null,
      },
    },
  };
}

// ----------------------------------------------------------------- remove
/** Delete the owner upload for one side and its objects. PSA rows stay. */
export async function removeUpload(db: SupabaseClient, cardId: number, side: Side): Promise<Outcome<{ removed: boolean }>> {
  const { data, error } = await db
    .from("card_images")
    .delete()
    .eq("card_id", cardId)
    .eq("side", side)
    .eq("source", "upload")
    .select("storage_path, thumb_path, preview_path, ebay_path");
  if (error) return fail(500, error.message);
  const rows = (data ?? []) as { storage_path: string; thumb_path: string | null; preview_path: string | null; ebay_path: string | null }[];
  const paths = rows.flatMap((r) => [r.storage_path, r.thumb_path, r.preview_path, r.ebay_path]).filter((x): x is string => !!x);
  if (paths.length) await db.storage.from(BUCKET).remove(paths);
  return { ok: true, value: { removed: rows.length > 0 } };
}

// ------------------------------------------------------------------- swap
/** Swap front/back of the owner uploads (033). PSA rows are untouched. */
export async function swapSides(db: SupabaseClient, cardId: number): Promise<Outcome<{ swapped: number }>> {
  if (!(await ownsCard(db, cardId))) return fail(404, "Card not found.");
  const { data, error } = await db.rpc("swap_card_image_sides", { p_card_id: cardId });
  if (error) return fail(500, error.message);
  return { ok: true, value: { swapped: Number(data ?? 0) } };
}

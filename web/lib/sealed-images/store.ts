// Sealed product photo writes and reads (schema/034). Every function takes
// the Supabase client to use: the routes pass the signed-in user's session
// client (anon key + RLS), the seed script its own signed-in client. Never a
// service-role client. No file passes through a JSON route or server-action
// body: the browser uploads the raw file to a signed Storage URL
// (<uid>/sealed/incoming/<uuid>) and finalize processes it server-side.
//
// sharp is loaded only when something is processed (dynamic import), so the
// read path (loadDisplayImages) stays light. Not for client components.

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { updateSealedLot } from "@/lib/sealedWrites";
import {
  BAD_TYPE_OR_SIZE,
  BUCKET,
  SEALED_IMAGE_COLUMNS,
  SIGNED_URL_TTL,
  STORED_MIME,
  type DisplayImage,
  type SealedImageRow,
  type SealedImageSource,
} from "./constants";
import { sealedProductKey } from "./key";
import { cleanupOrphanUploads, removeSealedImage, type Outcome } from "./objects";
import { groupHidden, resolveSealedImage, sealedGroupKey } from "./precedence";
import { shownImage, type ImageUrls, type SealedPhotoMap } from "./photoState";
import type { HeicDecoder, ProcessedSealedImage } from "./process";
import { incomingPath, isIncomingPath, storedPaths, type StoredPaths } from "./validate";

export { cleanupOrphanUploads, removeSealedImage, type Outcome };

const fail = (status: number, error: string, code?: string) => ({ ok: false as const, status, error, code });

// ------------------------------------------------------------------- sign
/** A signed UPLOAD url for <uid>/sealed/incoming/<uuid>. */
export async function signIncoming(
  client: SupabaseClient,
  userId: string,
  uuid: string = randomUUID(),
): Promise<Outcome<{ path: string; token: string; signedUrl: string }>> {
  const path = incomingPath(userId, uuid);
  const { data, error } = await client.storage.from(BUCKET).createSignedUploadUrl(path);
  if (error || !data) return fail(502, `Could not start the upload: ${error?.message ?? "no URL"}`);
  return { ok: true, value: { path: data.path ?? path, token: data.token, signedUrl: data.signedUrl } };
}

// ------------------------------------------------------ shared write path
export type StoreResult = { id: number; replaced: boolean; paths: StoredPaths; image: ProcessedSealedImage };

/**
 * Upload main + thumb to fresh paths, then put_sealed_image (034). On any
 * failure the new objects are removed; on success the replaced objects are
 * removed (best effort).
 */
export async function storeProcessedSealed(
  client: SupabaseClient,
  o: {
    userId: string;
    productKey: string;
    source: SealedImageSource;
    image: ProcessedSealedImage;
    sourceUrl?: string | null;
    filename?: string | null;
    uuid?: string;
  },
): Promise<Outcome<StoreResult>> {
  const p = storedPaths(o.userId, o.source, o.uuid ?? randomUUID());
  const bucket = client.storage.from(BUCKET);
  const written: string[] = [];
  const cleanup = async () => {
    if (written.length) await bucket.remove(written);
  };
  for (const [path, bytes] of [
    [p.storage_path, o.image.main.bytes],
    [p.thumb_path, o.image.thumb.bytes],
  ] as const) {
    const { error } = await bucket.upload(path, bytes, { contentType: STORED_MIME, upsert: false, cacheControl: "31536000" });
    if (error) {
      await cleanup();
      return fail(502, `Storage upload failed: ${error.message}`);
    }
    written.push(path);
  }

  const { data, error } = await client.rpc("put_sealed_image", {
    p_product_key: o.productKey,
    p_source: o.source,
    p_storage_path: p.storage_path,
    p_thumb_path: p.thumb_path,
    p_width: o.image.main.width,
    p_height: o.image.main.height,
    p_bytes: o.image.main.bytes.length,
    p_sha256: o.image.sha256,
    p_source_url: o.source === "stock" ? (o.sourceUrl ?? null) : null,
    p_original_filename: o.filename ?? null,
  });
  const row = (Array.isArray(data) ? data[0] : data) as
    | { id: number; replaced: boolean; old_storage_path: string | null; old_thumb_path: string | null }
    | null;
  if (error || !row) {
    await cleanup();
    return fail(500, `Could not save the photo: ${error?.message ?? "no row"}`);
  }
  const old = [row.old_storage_path, row.old_thumb_path].filter((x): x is string => !!x && !written.includes(x));
  if (old.length) {
    const { error: re } = await bucket.remove(old);
    if (re) console.warn(`sealed-images: replaced objects left behind: ${re.message}`);
  }
  return { ok: true, value: { id: Number(row.id), replaced: !!row.replaced, paths: p, image: o.image } };
}

// --------------------------------------------------------------- finalize
export type FinalizeValue = {
  id: number;
  productKey: string;
  replaced: boolean;
  width: number;
  height: number;
  bytes: number;
  /** The group's image after this upload: the upload always wins. */
  image: DisplayImage | null;
};

/** The caller has at least one unit (any status) with this product key. */
async function ownsProduct(client: SupabaseClient, productKey: string): Promise<boolean> {
  const { data } = await client.from("sealed_products").select("id").eq("product_key", productKey).limit(1);
  return (data ?? []).length > 0;
}

/**
 * Process <uid>/sealed/incoming/<uuid> and store it as the product's
 * source='upload' photo (replacing any previous upload; the stock row is
 * never touched). Deletes the incoming object and the replaced objects.
 */
export async function finalizeSealedImage(
  client: SupabaseClient,
  o: {
    userId: string;
    productKey: string;
    incomingPath: string;
    source?: "upload";
    filename?: string | null;
    decodeHeic?: HeicDecoder;
    uuid?: string;
  },
): Promise<Outcome<FinalizeValue>> {
  const productKey = sealedProductKey(o.productKey);
  if (!productKey) return fail(400, "productKey is required.");
  if (!isIncomingPath(o.incomingPath, o.userId)) return fail(400, "incomingPath is not your upload folder.");
  if (!(await ownsProduct(client, productKey))) return fail(404, "No sealed product with that name.");
  const bucket = client.storage.from(BUCKET);

  const { data: blob, error: dlError } = await bucket.download(o.incomingPath);
  if (dlError || !blob) return fail(404, "Upload not found. Upload the file again.", "incoming_missing");
  const input = new Uint8Array(await blob.arrayBuffer());

  const { processSealedImage, ImageRejected } = await import("./process");
  let image: ProcessedSealedImage;
  try {
    image = await processSealedImage(input, { decodeHeic: o.decodeHeic });
  } catch (e) {
    if (!(e instanceof ImageRejected)) throw e;
    // The file itself is the problem; Retry cannot help, so drop it.
    await bucket.remove([o.incomingPath]);
    const message = e.code === "bad_type" || e.code === "too_large" ? BAD_TYPE_OR_SIZE : e.message;
    return fail(e.code === "too_large" ? 413 : e.code === "bad_type" ? 415 : 422, message, e.code);
  }

  // Failures from here keep the incoming object so a retry can skip the upload.
  const put = await storeProcessedSealed(client, {
    userId: o.userId,
    productKey,
    source: "upload",
    image,
    filename: o.filename ?? null,
    uuid: o.uuid,
  });
  if (!put.ok) return put;
  await bucket.remove([o.incomingPath]);

  const urls = await signPaths(client, [put.value.paths.thumb_path, put.value.paths.storage_path]);
  const thumbUrl = urls.get(put.value.paths.thumb_path);
  const mainUrl = urls.get(put.value.paths.storage_path);
  return {
    ok: true,
    value: {
      id: put.value.id,
      productKey,
      replaced: put.value.replaced,
      width: image.main.width,
      height: image.main.height,
      bytes: image.main.bytes.length,
      image: thumbUrl && mainUrl ? { source: "upload", thumbUrl, mainUrl } : null,
    },
  };
}

// --------------------------------------------------------------- hide stock
/**
 * Hide / show the STOCK photo for a lot. A lot goes through the existing
 * lot-update path (updateSealedLot → every unit). Legacy units with no
 * lot_id are addressed by id.
 */
export async function setHideStock(
  client: SupabaseClient,
  target: { lotId: string } | { unitIds: number[] },
  hidden: boolean,
): Promise<Outcome<{ updated: number }>> {
  if ("lotId" in target) {
    const r = await updateSealedLot(client, target.lotId, { hide_stock_image: hidden });
    if (r.ok) return { ok: true, value: { updated: r.units.length } };
    if (r.error === "Nothing changed.") return { ok: true, value: { updated: 0 } };
    return fail(400, r.error ?? Object.values(r.errors ?? {})[0] ?? "Could not update the lot.");
  }
  const ids = target.unitIds.filter((x) => Number.isSafeInteger(x) && x > 0);
  if (ids.length === 0) return fail(400, "No units.");
  const { data, error } = await client.from("sealed_products").update({ hide_stock_image: hidden }).in("id", ids).select("id");
  if (error) return fail(500, error.message);
  return { ok: true, value: { updated: (data ?? []).length } };
}

// ------------------------------------------------------------------- reads
async function signPaths(client: SupabaseClient, paths: (string | null | undefined)[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(paths.filter((p): p is string => !!p))];
  if (!unique.length) return out;
  const { data } = await client.storage.from(BUCKET).createSignedUrls(unique, SIGNED_URL_TTL);
  for (const s of data ?? []) if (s.path && s.signedUrl) out.set(s.path, s.signedUrl);
  return out;
}

export type DisplayUnit = { id: number; lot_id: string | null; product_key: string; hide_stock_image: boolean };

type GroupRead = { productKey: string; hidden: boolean; rows: SealedImageRow[] };

/** Group the units (key = lot_id, else unit-{id}) and read their images in ONE query. */
async function readGroups(client: SupabaseClient, units: readonly DisplayUnit[]): Promise<Map<string, GroupRead>> {
  const groups = new Map<string, DisplayUnit[]>();
  for (const u of units) {
    const k = sealedGroupKey(u);
    const g = groups.get(k);
    if (g) g.push(u);
    else groups.set(k, [u]);
  }
  const out = new Map<string, GroupRead>();
  if (groups.size === 0) return out;

  const keyOf = (g: DisplayUnit[]) => [...g].sort((a, b) => a.id - b.id)[0].product_key;
  const keys = [...new Set([...groups.values()].map(keyOf).filter(Boolean))];
  const byKey = new Map<string, SealedImageRow[]>();
  if (keys.length) {
    const { data, error } = await client.from("sealed_images").select(SEALED_IMAGE_COLUMNS).in("product_key", keys);
    if (error) throw new Error(`sealed_images: ${error.message}`);
    for (const r of (data ?? []) as unknown as SealedImageRow[]) {
      const list = byKey.get(r.product_key);
      if (list) list.push(r);
      else byKey.set(r.product_key, [r]);
    }
  }
  for (const [gk, g] of groups) {
    const productKey = keyOf(g);
    out.set(gk, { productKey, hidden: groupHidden(g), rows: byKey.get(productKey) ?? [] });
  }
  return out;
}

/**
 * The image per Sealed-tab group (key = lot_id, else unit-{id}). One
 * sealed_images read and ONE createSignedUrls call for the whole page.
 * A group whose units span several product keys (a hand-edited mixed lot)
 * uses its lowest-id unit's key, matching the sale description rule.
 */
export async function loadDisplayImages(
  client: SupabaseClient,
  units: readonly DisplayUnit[],
): Promise<Map<string, DisplayImage | null>> {
  const groups = await readGroups(client, units);
  const out = new Map<string, DisplayImage | null>();
  if (groups.size === 0) return out;
  const resolved = new Map<string, ReturnType<typeof resolveSealedImage>>();
  for (const [gk, g] of groups) resolved.set(gk, resolveSealedImage(g.rows, { hideStock: g.hidden }));
  const urls = await signPaths(client, [...resolved.values()].flatMap((r) => (r ? [r.thumb_path, r.storage_path] : [])));
  for (const [gk, r] of resolved) {
    const thumbUrl = r && urls.get(r.thumb_path);
    const mainUrl = r && urls.get(r.storage_path);
    out.set(gk, r && thumbUrl && mainUrl ? { source: r.source, thumbUrl, mainUrl } : null);
  }
  return out;
}

/**
 * loadDisplayImages plus what the drawer needs (photoState.ts): the upload
 * AND the stock image of each group's product, whichever shows, and the
 * lot's hide flag. Same single read, same ONE createSignedUrls call (it
 * signs the stock image behind an upload or a hide too). Plain object, so it
 * can be passed to a client component.
 */
export async function loadSealedPhotos(client: SupabaseClient, units: readonly DisplayUnit[]): Promise<SealedPhotoMap> {
  const groups = await readGroups(client, units);
  const out: SealedPhotoMap = {};
  if (groups.size === 0) return out;
  const urls = await signPaths(client, [...groups.values()].flatMap((g) => g.rows.flatMap((r) => [r.thumb_path, r.storage_path])));
  const urlsOf = (r: SealedImageRow | undefined): ImageUrls | null => {
    const thumbUrl = r && urls.get(r.thumb_path);
    const mainUrl = r && urls.get(r.storage_path);
    return thumbUrl && mainUrl ? { thumbUrl, mainUrl } : null;
  };
  for (const [gk, g] of groups) {
    const upload = urlsOf(g.rows.find((r) => r.source === "upload"));
    const stock = urlsOf(g.rows.find((r) => r.source === "stock"));
    out[gk] = { shown: shownImage({ upload, stock, hidden: g.hidden }), upload, stock, hidden: g.hidden, productKey: g.productKey };
  }
  return out;
}

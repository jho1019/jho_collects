// Row + object deletes for sealed product photos. Split from store.ts so
// lib/sealedWrites.ts can call the orphan cleanup without an import cycle
// (store.ts's setHideStock goes through sealedWrites' lot-update path) and
// without loading sharp. Every function takes the caller's SupabaseClient:
// the session client in the app (RLS: own rows only).

import type { SupabaseClient } from "@supabase/supabase-js";
import { BUCKET, type SealedImageSource } from "./constants";

export type Outcome<T> = { ok: true; value: T } | { ok: false; status: number; error: string; code?: string };

/**
 * Delete the (productKey, source) row(s) visible to the caller and their
 * Storage objects. A storage failure is reported in `storageError` but the
 * row is already gone (a leftover object is a cheap orphan).
 */
export async function removeSealedImage(
  client: SupabaseClient,
  o: { productKey: string; source: SealedImageSource },
): Promise<Outcome<{ removed: boolean; paths: string[]; storageError: string | null }>> {
  const { data, error } = await client
    .from("sealed_images")
    .delete()
    .eq("product_key", o.productKey)
    .eq("source", o.source)
    .select("storage_path, thumb_path");
  if (error) return { ok: false, status: 500, error: error.message };
  const rows = (data ?? []) as { storage_path: string; thumb_path: string }[];
  const paths = rows.flatMap((r) => [r.storage_path, r.thumb_path]).filter(Boolean);
  let storageError: string | null = null;
  if (paths.length) {
    const { error: se } = await client.storage.from(BUCKET).remove(paths);
    if (se) storageError = se.message;
  }
  return { ok: true, value: { removed: rows.length > 0, paths, storageError } };
}

/**
 * After sealed units are deleted: for each product key with NO unit left
 * (any status), remove the OWNER upload row + objects. Stock rows stay —
 * they are catalog, not the owner's data. Best effort: never throws, logs a
 * message only. Returns the keys whose upload was removed.
 */
export async function cleanupOrphanUploads(client: SupabaseClient, productKeys: readonly (string | null | undefined)[]): Promise<string[]> {
  const removed: string[] = [];
  for (const key of new Set(productKeys.filter((k): k is string => !!k))) {
    try {
      const left = await client.from("sealed_products").select("id").eq("product_key", key).limit(1);
      if (left.error) throw new Error(left.error.message);
      if ((left.data ?? []).length > 0) continue;
      const r = await removeSealedImage(client, { productKey: key, source: "upload" });
      if (!r.ok) throw new Error(r.error);
      if (r.value.storageError) console.warn(`sealed-images: orphan objects left for a deleted product: ${r.value.storageError}`);
      if (r.value.removed) removed.push(key);
    } catch (e) {
      console.warn(`sealed-images: orphan upload cleanup failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return removed;
}

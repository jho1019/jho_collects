// Batch-signed read URLs for card photos, the same pattern as /buying and
// /releases. Kept apart from store.ts so pages that only show thumbs do not
// load sharp.
//
// TTL defaults to SIGNED_URL_TTL (1 hour). /gallery passes
// GALLERY_SIGNED_URL_TTL (24 hours, lib/gallery.ts) so a display wall left
// open all day keeps its photos without any refresh timer or polling.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BUCKET, SIGNED_URL_TTL } from "./constants";

export async function signPaths(
  db: SupabaseClient,
  paths: (string | null | undefined)[],
  expiresIn: number = SIGNED_URL_TTL,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(paths.filter((p): p is string => !!p))];
  if (!unique.length) return out;
  const { data } = await db.storage.from(BUCKET).createSignedUrls(unique, expiresIn);
  for (const s of data ?? []) if (s.path && s.signedUrl) out.set(s.path, s.signedUrl);
  return out;
}

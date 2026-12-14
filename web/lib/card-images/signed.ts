// Batch-signed read URLs for card photos (1 hour), the same pattern as
// /buying and /releases. Kept apart from store.ts so pages that only show
// thumbs do not load sharp.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BUCKET, SIGNED_URL_TTL } from "./constants";

export async function signPaths(db: SupabaseClient, paths: (string | null | undefined)[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(paths.filter((p): p is string => !!p))];
  if (!unique.length) return out;
  const { data } = await db.storage.from(BUCKET).createSignedUrls(unique, SIGNED_URL_TTL);
  for (const s of data ?? []) if (s.path && s.signedUrl) out.set(s.path, s.signedUrl);
  return out;
}

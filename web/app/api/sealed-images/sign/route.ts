import { json, sealedImagesRoute } from "@/lib/sealed-images/route";
import { signIncoming } from "@/lib/sealed-images/store";

// POST /api/sealed-images/sign  {}
// → { path, token, signedUrl }: a signed UPLOAD url for
// <user_id>/sealed/incoming/<uuid>. The browser uploads the raw file there
// itself (supabase.storage.from("sealed-images").uploadToSignedUrl(path,
// token, file, { contentType }) — the bucket accepts jpeg/png/webp/heic/heif
// up to 15 MiB), then calls /api/sealed-images/finalize.
export const POST = sealedImagesRoute(async ({ db, userId }) => {
  const r = await signIncoming(db, userId);
  return r.ok ? json(200, r.value) : json(r.status, { error: r.error });
});

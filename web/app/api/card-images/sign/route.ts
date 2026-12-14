import { cardImagesRoute, json } from "@/lib/card-images/route";
import { signUpload } from "@/lib/card-images/store";
import { validateSignRequest } from "@/lib/card-images/validate";

// POST /api/card-images/sign  { card_id, side, mime, bytes, filename }
// → { path, token, signed_url } for <user_id>/cards/<card_id>/<side>/inbox/<uuid>.<ext>.
// The browser then uploads the file itself to that URL
// (supabase.storage.from("card-images").uploadToSignedUrl(path, token, file),
// or a PUT to signed_url), then calls /api/card-images/finalize.
export const POST = cardImagesRoute(async ({ db, userId, body }) => {
  const v = validateSignRequest(body);
  if (!v.ok) return json(v.status, { error: v.error });
  const r = await signUpload(db, userId, v.value);
  return r.ok ? json(200, r.value) : json(r.status, { error: r.error });
});

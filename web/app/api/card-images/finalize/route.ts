import { cardImagesRoute, json } from "@/lib/card-images/route";
import { finalizeUpload } from "@/lib/card-images/store";
import { validateFinalizeRequest } from "@/lib/card-images/validate";

// POST /api/card-images/finalize  { card_id, side, inbox_path, filename? }
// Verifies, converts (HEIC → JPEG q92), strips metadata, writes the thumb /
// preview (/ eBay copy), saves the source='upload' row for that side —
// replacing any previous upload, never the PSA scan — and deletes the inbox
// object. One file per call; front and back may run at the same time.
// Independent of the card editor's Save.
export const maxDuration = 60;

export const POST = cardImagesRoute(async ({ db, userId, body }) => {
  const v = validateFinalizeRequest(body, userId);
  if (!v.ok) return json(v.status, { error: v.error });
  const r = await finalizeUpload(db, userId, v.value);
  return r.ok ? json(200, r.value) : json(r.status, { error: r.error, code: r.code });
});

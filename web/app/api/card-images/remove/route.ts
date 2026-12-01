import { cardImagesRoute, json } from "@/lib/card-images/route";
import { removeUpload } from "@/lib/card-images/store";
import { validateCardSide } from "@/lib/card-images/validate";

// POST /api/card-images/remove  { card_id, side }
// Deletes the owner upload for that side and its objects. A PSA scan on the
// same side stays (and becomes what the card shows, for a slab).
export const POST = cardImagesRoute(async ({ db, body }) => {
  const v = validateCardSide(body, true);
  if (!v.ok) return json(v.status, { error: v.error });
  const r = await removeUpload(db, v.value.card_id, v.value.side!);
  return r.ok ? json(200, r.value) : json(r.status, { error: r.error });
});

import { cardImagesRoute, json } from "@/lib/card-images/route";
import { swapSides } from "@/lib/card-images/store";
import { validateCardSide } from "@/lib/card-images/validate";

// POST /api/card-images/swap  { card_id }
// Swaps front/back of the owner uploads (swap_card_image_sides, 033). A
// lone front becomes a back. PSA scans are not touched.
export const POST = cardImagesRoute(async ({ db, body }) => {
  const v = validateCardSide(body, false);
  if (!v.ok) return json(v.status, { error: v.error });
  const r = await swapSides(db, v.value.card_id);
  return r.ok ? json(200, r.value) : json(r.status, { error: r.error });
});

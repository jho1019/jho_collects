import { json, revalidateSealed, sealedImagesRoute } from "@/lib/sealed-images/route";
import { removeSealedImage } from "@/lib/sealed-images/store";
import { validateRemoveRequest } from "@/lib/sealed-images/validate";

// POST /api/sealed-images/remove  { productKey | productName }
// Deletes the product's OWNER photo (row + objects). The stock row is never
// touched here; if one exists it becomes what the product shows (unless a
// lot hides stock).
export const POST = sealedImagesRoute(async ({ db, body }) => {
  const v = validateRemoveRequest(body);
  if (!v.ok) return json(v.status, { error: v.error });
  const r = await removeSealedImage(db, { productKey: v.value.productKey, source: "upload" });
  if (!r.ok) return json(r.status, { error: r.error });
  revalidateSealed();
  return json(200, { productKey: v.value.productKey, removed: r.value.removed });
});

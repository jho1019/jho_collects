import { json, revalidateSealed, sealedImagesRoute } from "@/lib/sealed-images/route";
import { finalizeSealedImage } from "@/lib/sealed-images/store";
import { validateFinalizeRequest } from "@/lib/sealed-images/validate";

// POST /api/sealed-images/finalize  { incomingPath, productName | productKey, filename? }
// Sniffs the bytes (JPEG/PNG/WEBP/HEIC only), bakes EXIF orientation, strips
// metadata, writes a <=600 px WebP + 96 px thumb, and saves them as the
// product's OWNER photo (source='upload'), replacing any previous upload —
// never the stock row. Deletes the incoming object and the replaced
// objects. Returns the group's resolved image (the upload).
export const maxDuration = 60;

export const POST = sealedImagesRoute(async ({ db, userId, body }) => {
  const v = validateFinalizeRequest(body, userId);
  if (!v.ok) return json(v.status, { error: v.error });
  const r = await finalizeSealedImage(db, { userId, ...v.value });
  if (!r.ok) return json(r.status, { error: r.error, code: r.code });
  revalidateSealed();
  return json(200, r.value);
});

// Photos for an eBay listing (Phase 2 executor input). Per side: the owner
// upload if present, else the PSA scan (slabs only), else missing — the same
// rule as the inventory list and schema/033's card_primary_images view.
// A missing front must block publish; a missing back is a warning.
//
// Pass the service-role client (lib/supabase/admin.ts) from a machine
// request; a signed-in session client also works under RLS. Bytes are
// downloaded and pushed to the Media API createImageFromFile — the bucket
// stays private and no signed URL is handed to eBay.

import type { SupabaseClient } from "@supabase/supabase-js";
import { BUCKET, CARD_IMAGE_COLUMNS, type CardImageRow, type ImageSource, type Side } from "./constants";
import { hasCert, primaryImages } from "./precedence";

export type ListingImage = {
  side: Side;
  source: ImageSource;
  /** ebay_path when finalize made one (original over 12 MB / 15000 px sum), else storage_path. */
  path: string;
  /** MIME of `path` (the eBay derivative is always JPEG). */
  mime: string;
  /** true when `path` is the eBay derivative rather than the original. */
  derivative: boolean;
  /** Dimensions / size / hash of the stored ORIGINAL. */
  width: number;
  height: number;
  bytes: number;
  sha256: string;
};

export type ListingImages = {
  card_id: number;
  front: ListingImage | null;
  back: ListingImage | null;
  missing: Side[];
  /** False when the front is missing: eBay needs at least one picture. */
  publishable: boolean;
};

export class CardNotFound extends Error {}

export function toListingImage(row: CardImageRow): ListingImage {
  const derivative = !!row.ebay_path;
  return {
    side: row.side,
    source: row.source,
    path: row.ebay_path ?? row.storage_path,
    mime: derivative ? "image/jpeg" : row.mime,
    derivative,
    width: row.width,
    height: row.height,
    bytes: row.bytes,
    sha256: row.sha256,
  };
}

/** Pure core: rows for one card + whether it has a cert. */
export function listingImagesFromRows(cardId: number, rows: readonly CardImageRow[], cardHasCert: boolean): ListingImages {
  const pick = primaryImages(rows, cardHasCert);
  const front = pick.front ? toListingImage(pick.front) : null;
  const back = pick.back ? toListingImage(pick.back) : null;
  const missing: Side[] = [];
  if (!front) missing.push("front");
  if (!back) missing.push("back");
  return { card_id: cardId, front, back, missing, publishable: !!front };
}

export async function listingImagesForCard(db: SupabaseClient, cardId: number): Promise<ListingImages> {
  const [{ data: card, error: cardErr }, { data: rows, error: rowsErr }] = await Promise.all([
    db.from("cards").select("id, cert_number").eq("id", cardId).maybeSingle(),
    db.from("card_images").select(CARD_IMAGE_COLUMNS).eq("card_id", cardId),
  ]);
  if (cardErr) throw new Error(`cards: ${cardErr.message}`);
  if (!card) throw new CardNotFound(`Card ${cardId} not found.`);
  if (rowsErr) throw new Error(`card_images: ${rowsErr.message}`);
  return listingImagesFromRows(cardId, (rows ?? []) as CardImageRow[], hasCert(card as { cert_number: string | null }));
}

export async function listingImageBytes(db: SupabaseClient, img: ListingImage): Promise<Uint8Array> {
  const { data, error } = await db.storage.from(BUCKET).download(img.path);
  if (error || !data) throw new Error(`Could not download ${img.side} photo: ${error?.message ?? "no data"}`);
  return new Uint8Array(await data.arrayBuffer());
}

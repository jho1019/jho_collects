import { createHash } from "node:crypto";
import type { CardListing } from "./builder";

// Approval hash for a card -> eBay create: SHA-256 over the exact payloads
// the builder produces, so the executor can prove the listing it is about to
// send is the one Johnny approved. Pure. propose.ts stores it in
// listing_actions.params.payload_hash (immutable after insert, schema/030);
// create-executor.ts recomputes it with THIS function from the current card
// and refuses with stale_approval when it differs.
//
// Hashed (v1):
//   inventoryItem   minus product.imageUrls (placeholders until the Media API
//                   upload, then eBay URLs: they change without the card
//                   changing)
//   offer           as built: price, category, listing description, policy
//                   ids and merchant location key. A policy missing at
//                   proposal time hashes as absent; configuring it later makes
//                   the approval stale ON PURPOSE (Johnny approved a listing
//                   without that policy; the shipping policy decides what the
//                   buyer pays).
//   photos          [{side, sha256}] — the CONTENT of the front/back photos
//                   (card_primary_images.sha256). A replaced photo is stale;
//                   a re-upload of the same bytes is not. Paths / mime are
//                   left out: they say where the bytes live, not what they are.
//
// Always computed, even when the builder reports errors (missing config,
// missing photo): it hashes whatever is deterministic, and the executor
// refuses a build with errors anyway. Canonical JSON = keys sorted at every
// depth, undefined dropped, arrays kept in order.

export const PAYLOAD_HASH_VERSION = 1;

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

/** The object that is hashed (exported for tests / debugging). */
export function payloadHashInput(l: Pick<CardListing, "inventoryItem" | "offer" | "photos">) {
  const { imageUrls: _urls, ...product } = l.inventoryItem.product;
  void _urls;
  return {
    v: PAYLOAD_HASH_VERSION,
    inventoryItem: { ...l.inventoryItem, product },
    offer: l.offer,
    photos: l.photos.map((p) => ({ side: p.side, sha256: p.sha256 })),
  };
}

/** "sha256:<64 hex>". */
export function listingPayloadHash(l: Pick<CardListing, "inventoryItem" | "offer" | "photos">): string {
  return `sha256:${createHash("sha256").update(canonicalJson(payloadHashInput(l))).digest("hex")}`;
}

/** Short form for chat: "sha256:1a2b3c4d5e6f". */
export const shortHash = (h: string) => h.slice(0, "sha256:".length + 12);

import type { CardForListing, PrimaryImageRow } from "../../card-listing/builder";
import type { PolicyIds } from "../../cdp/payloads";

// Card 113 fixtures for the card-listing builder, propose and executor tests.

/** Card 113 as stored (fields as in the local DB). */
export const CARD_113: CardForListing = {
  id: 113, sku: null, title: "1998 Bowman Chrome #1 Peyton Manning PSA 10",
  player: "Peyton Manning", year: "1998", set_name: "Bowman Chrome", card_number: "1", parallel: null,
  grader: "PSA", grade: "10", cert_number: "86716909", sport: "football", serial_number: null,
  category: "business", status: "held",
};

export const SHA = (c: string) => c.repeat(64);
export const IMAGES_113: PrimaryImageRow[] = [
  { card_id: 113, side: "back", source: "upload", listing_path: "u/cards/113/back/b.jpg", mime: "image/jpeg", ebay_path: null, sha256: SHA("b") },
  { card_id: 113, side: "front", source: "upload", listing_path: "u/cards/113/front/f.jpg", mime: "image/jpeg", ebay_path: null, sha256: SHA("a") },
];

export const POLICIES: PolicyIds = {
  fulfillmentPolicyId: "111", paymentPolicyId: "222", returnPolicyId: "333", merchantLocationKey: "home",
};


import type { CardForListing, PrimaryImageRow } from "../../card-listing/builder";

// Cards 44, 66 and 74 as stored (copied from the test-card shortlist export).
// Used for title and fulfillment-policy tests.

export const CARD_44: CardForListing = {
  id: 44, sku: null, title: "2023-24 Donruss Optic #8 Victor Wembanyama Express Lane Holo", player: "Victor Wembanyama", year: "2023",
  set_name: "2023-24 Donruss Optic", card_number: "8", parallel: "Express Lane Holo", grader: null, grade: null, cert_number: null,
  sport: "basketball", serial_number: null, category: "business", status: "held",
};

export const CARD_66: CardForListing = {
  id: 66, sku: null, title: "2024-25 Bowman's Best University #BM-1 Cooper Flagg Bowman Geometric Refractor", player: "Cooper Flagg",
  year: "2024", set_name: "2024-25 Bowman's Best University", card_number: "BM-1", parallel: "Bowman Masterpieces Geometric Refractor",
  grader: null, grade: null, cert_number: null, sport: "basketball", serial_number: null, category: "business", status: "held",
};

export const CARD_74: CardForListing = {
  id: 74, sku: null, title: "2024 Topps Now Olympic Games #26c LeBron James / Steph Curry / Kevin Durant",
  player: "LeBron James / Steph Curry / Kevin Durant", year: "2024", set_name: "2024 Topps Now Olympic / Paralympic Games",
  card_number: "26c", parallel: "Blue Topps logo", grader: null, grade: null, cert_number: null, sport: "multisport",
  serial_number: null, category: "business", status: "held",
};

export const imagesFor = (cardId: number): PrimaryImageRow[] => (["front", "back"] as const).map((side) => ({
  card_id: cardId, side, source: "upload", listing_path: `u/cards/${cardId}/${side}/x.jpg`, mime: "image/jpeg", ebay_path: null,
  sha256: (side === "front" ? "a" : "b").repeat(64),
}));

// Shapes shared by the read-only listing sync (plan.ts, run.ts,
// supabase-repo.ts). The sync mirrors eBay's ACTIVE listings into
// ebay_listings (schema/024 + 030). It never writes to eBay, cards,
// transactions or listing_events.

export type MirrorSource = "inventory" | "trading" | "both";
export type MirrorStatus = "unpublished" | "published" | "ended";

/** An ebay_listings row as the sync reads it. Money is a "12.34" string. */
export interface MirrorRow {
  id: number;
  listing_id: string | null;
  offer_id: string | null;
  sku: string | null;
  card_id: number | null;
  title: string | null;
  price: string | null;
  currency: string | null;
  quantity_available: number | null;
  watch_count: number | null;
  listed_at: string | null;
  url: string | null;
  source: MirrorSource | null;
  status: MirrorStatus;
}

/** One of the owner's cards. pc cards are included on purpose (see plan.ts). */
export interface OwnerCard {
  id: number;
  sku: string | null;
  title: string;
  category: string;
  status: string;
}

/** What the sync writes for one active listing (environment, timestamps added by the repo). */
export interface MirrorWrite {
  listing_id: string;
  offer_id: string | null;
  sku: string | null;
  card_id: number | null;
  title: string | null;
  price: string | null;
  currency: string | null;
  quantity_available: number | null;
  watch_count: number | null;
  listed_at: string | null;
  url: string | null;
  source: MirrorSource;
  status: "published";
}

/** Columns compared to decide update vs unchanged (last_seen_at is not one). */
export const COMPARED: (keyof MirrorWrite)[] = [
  "offer_id", "sku", "card_id", "title", "price", "currency", "quantity_available",
  "watch_count", "listed_at", "url", "source", "status",
];

export type EndedRefusal = "empty_fetch" | "incomplete_fetch";

export type SyncFlag =
  | "ambiguous_sku"          // several active listings carry this SKU: none is linked by it
  | "ambiguous_card_sku"     // several of the owner's cards carry this SKU (should be impossible: unique per owner)
  | "sku_conflict"           // SKU already held by a different mirror row; not written on this one
  | "pc_linked";             // linked to a personal-collection card (end allowed, reprice/relist blocked)

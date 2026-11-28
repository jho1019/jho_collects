import type { Listing } from "../listings";
import { money2 } from "../money";
import {
  COMPARED,
  type EndedRefusal, type MirrorRow, type MirrorSource, type MirrorWrite, type OwnerCard, type SyncFlag,
} from "./types";

// Pure planner for the read-only listing sync. Given what eBay returned
// (Inventory + Trading, merged), the current ebay_listings rows for this
// environment and the owner's cards, decide what to write. No I/O.
//
// Rules:
//   * Only ACTIVE listings with a listing id are mirrored. Unpublished
//     Inventory offers stay as the CDP import wrote them.
//   * Match an eBay listing to a mirror row by listing id, else by SKU when
//     that row's listing is not itself active (a relist under the same SKU).
//   * Card link: cards.sku = listing SKU for the owner, including pc cards —
//     the listing-action PC guard resolves cards through this link, so a pc
//     card must be visible here. (Consumers that must skip pc cards still do:
//     the sold-order sync's card reads exclude pc.) No SKU match keeps the
//     existing link. A SKU shared by several active listings links none of
//     them by SKU and is flagged.
//   * Ended: a published mirror row eBay no longer returns is an ended
//     candidate. They are marked ended ONLY when the fetch was complete and
//     non-empty. Zero active listings while we mirror published ones is
//     treated as a bad read, never as "everything ended".

export interface PlanInput {
  fetched: Listing[];
  /** Every page of every source was read. */
  complete: boolean;
  existing: MirrorRow[];
  cards: OwnerCard[];
}

export interface PlannedUpdate {
  id: number;
  /** Matched on listing id (bulk upsert is safe) vs relinked by SKU (update by id). */
  matchedBy: "listing_id" | "sku";
  row: MirrorWrite;
  changed: (keyof MirrorWrite)[];
}

export interface ListingSyncPlan {
  inserts: MirrorWrite[];
  updates: PlannedUpdate[];
  /** Ids whose content is unchanged: only last_seen_at is touched. */
  unchanged: number[];
  endedCandidates: { id: number; listing_id: string; title: string | null }[];
  /** Why ended candidates will NOT be marked, if so. */
  endedRefused: EndedRefusal | null;
  flags: { listing_id: string; flag: SyncFlag; detail?: string }[];
  counts: Record<string, number>;
}

function sourceOf(l: Listing): MirrorSource {
  const inv = l.sources.includes("inventory");
  const tr = l.sources.includes("trading");
  return inv && tr ? "both" : inv ? "inventory" : "trading";
}

function same(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

/** Timestamps compare by instant: PostgREST renders "+00:00", eBay "Z". */
function sameTime(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return a === b;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isNaN(ta) || Number.isNaN(tb) ? a === b : ta === tb;
}

export function planListingSync(input: PlanInput): ListingSyncPlan {
  const flags: ListingSyncPlan["flags"] = [];

  // Active listings with an id, deduped on id, in a stable order.
  const byId = new Map<string, Listing>();
  let skippedNoListingId = 0;
  let notActive = 0;
  for (const l of input.fetched) {
    if (l.status !== "ACTIVE") { notActive++; continue; }
    if (!l.listing_id) { skippedNoListingId++; continue; }
    if (!byId.has(l.listing_id)) byId.set(l.listing_id, l);
  }
  const active = [...byId.values()].sort((a, b) => a.listing_id!.localeCompare(b.listing_id!));
  const activeIds = new Set(byId.keys());

  const skuListings = new Map<string, number>();
  for (const l of active) if (l.sku) skuListings.set(l.sku, (skuListings.get(l.sku) ?? 0) + 1);

  const cardsBySku = new Map<string, OwnerCard[]>();
  for (const c of input.cards) if (c.sku) cardsBySku.set(c.sku, [...(cardsBySku.get(c.sku) ?? []), c]);
  const cardsById = new Map(input.cards.map((c) => [c.id, c]));

  const rowByListing = new Map<string, MirrorRow>();
  const rowBySku = new Map<string, MirrorRow>();
  for (const r of input.existing) {
    if (r.listing_id) rowByListing.set(r.listing_id, r);
    if (r.sku) rowBySku.set(r.sku, r);
  }

  const claimed = new Set<number>();
  const writtenSkus = new Set<string>();
  const inserts: MirrorWrite[] = [];
  const updates: PlannedUpdate[] = [];
  const unchanged: number[] = [];
  let linked = 0, pcLinked = 0, legacyWithoutOffer = 0;
  const bySource: Record<MirrorSource, number> = { inventory: 0, trading: 0, both: 0 };

  for (const l of active) {
    const id = l.listing_id!;
    let row = rowByListing.get(id);
    let matchedBy: PlannedUpdate["matchedBy"] = "listing_id";
    if (!row && l.sku) {
      const cand = rowBySku.get(l.sku);
      if (cand && !claimed.has(cand.id) && (!cand.listing_id || !activeIds.has(cand.listing_id))) {
        row = cand;
        matchedBy = "sku";
      }
    }
    if (row) claimed.add(row.id);

    // SKU to write: must not collide with another row's unique (environment, sku).
    let sku: string | null = l.sku;
    if (sku) {
      const holder = rowBySku.get(sku);
      const conflict = (holder && holder.id !== row?.id) || writtenSkus.has(sku);
      if (conflict) {
        flags.push({ listing_id: id, flag: "sku_conflict", detail: sku });
        sku = row?.sku ?? null;
      }
    }
    if (sku) writtenSkus.add(sku);

    // Card link.
    let cardId: number | null = row?.card_id ?? null;
    if (l.sku) {
      if ((skuListings.get(l.sku) ?? 0) > 1) {
        flags.push({ listing_id: id, flag: "ambiguous_sku", detail: l.sku });
      } else {
        const cs = cardsBySku.get(l.sku) ?? [];
        if (cs.length === 1) cardId = cs[0].id;
        else if (cs.length > 1) flags.push({ listing_id: id, flag: "ambiguous_card_sku", detail: l.sku });
      }
    }
    if (cardId !== null) {
      linked++;
      if (cardsById.get(cardId)?.category === "pc") {
        pcLinked++;
        flags.push({ listing_id: id, flag: "pc_linked", detail: String(cardId) });
      }
    }

    const source = sourceOf(l);
    bySource[source]++;
    const offerId = l.offer_id ?? row?.offer_id ?? null;
    if (!offerId) legacyWithoutOffer++;

    const write: MirrorWrite = {
      listing_id: id,
      offer_id: offerId,
      sku,
      card_id: cardId,
      title: l.title ?? row?.title ?? null,
      price: money2(l.price) ?? row?.price ?? null,
      currency: l.currency ?? row?.currency ?? null,
      quantity_available: l.quantity_available ?? null,
      watch_count: l.watch_count ?? null,
      listed_at: l.listed_at ?? row?.listed_at ?? null,
      url: l.url ?? row?.url ?? null,
      source,
      status: "published",
    };

    if (!row) {
      inserts.push(write);
      continue;
    }
    const changed = COMPARED.filter((k) =>
      k === "listed_at" ? !sameTime(write.listed_at, row!.listed_at)
        : k === "price" ? !same(write.price, money2(row!.price))
          : k === "listing_id" ? false
            : !same(write[k], (row as unknown as Record<string, unknown>)[k]));
    if (matchedBy === "sku" && row.listing_id !== id) changed.unshift("listing_id");
    if (changed.length) updates.push({ id: row.id, matchedBy, row: write, changed });
    else unchanged.push(row.id);
  }

  const endedCandidates = input.existing
    .filter((r) => r.status === "published" && r.listing_id && !activeIds.has(r.listing_id) && !claimed.has(r.id))
    .map((r) => ({ id: r.id, listing_id: r.listing_id!, title: r.title }));
  let endedRefused: EndedRefusal | null = null;
  if (endedCandidates.length) {
    if (!input.complete) endedRefused = "incomplete_fetch";
    else if (active.length === 0) endedRefused = "empty_fetch";
  }

  const counts: Record<string, number> = {
    fetched: input.fetched.length,
    active: active.length,
    not_active: notActive,
    skipped_no_listing_id: skippedNoListingId,
    source_inventory: bySource.inventory,
    source_trading: bySource.trading,
    source_both: bySource.both,
    inserts: inserts.length,
    updates: updates.length,
    unchanged: unchanged.length,
    ended_candidates: endedCandidates.length,
    linked,
    unlinked: active.length - linked,
    pc_linked: pcLinked,
    legacy_without_offer: legacyWithoutOffer,
    ambiguous_sku: flags.filter((f) => f.flag === "ambiguous_sku").length,
    ambiguous_card_sku: flags.filter((f) => f.flag === "ambiguous_card_sku").length,
    sku_conflicts: flags.filter((f) => f.flag === "sku_conflict").length,
  };

  return { inserts, updates, unchanged, endedCandidates, endedRefused, flags, counts };
}

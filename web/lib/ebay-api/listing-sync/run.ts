import type { EbayEnvironment } from "../config";
import type { Listing } from "../listings";
import { planListingSync } from "./plan";
import type { MirrorRow, MirrorWrite, OwnerCard } from "./types";

// Read-only listing sync orchestration: fetch from eBay (READ calls only:
// Inventory GETs + Trading GetMyeBaySelling) -> plan (pure) -> write to
// ebay_listings. dry_run computes the plan and writes NOTHING.
//
// The repo below is the only writer, and it writes only ebay_listings. There
// is no method for eBay, cards, transactions or listing_events.

export interface ListingSyncRepo {
  getMirror(env: EbayEnvironment): Promise<MirrorRow[]>;
  /** The owner's cards with these SKUs or ids, pc included. */
  getOwnerCards(q: { skus: string[]; ids: number[] }): Promise<OwnerCard[]>;
  /** Insert-or-update on (environment, listing_id). */
  upsertByListing(env: EbayEnvironment, rows: MirrorWrite[], seenAt: Date): Promise<void>;
  /** A row relinked by SKU to a new listing id. */
  updateById(env: EbayEnvironment, id: number, row: MirrorWrite, seenAt: Date): Promise<void>;
  touchSeen(env: EbayEnvironment, ids: number[], seenAt: Date): Promise<void>;
  /** Only rows still 'published' are changed. */
  markEnded(env: EbayEnvironment, ids: number[]): Promise<number>;
}

export interface FetchedListings {
  listings: Listing[];
  complete: boolean;
  fetched: { inventory: number; trading: number };
}

export interface ListingSyncDeps {
  environment: EbayEnvironment;
  repo: ListingSyncRepo;
  fetchListings: () => Promise<FetchedListings>;
  now?: () => Date;
}

export interface ListingSyncOptions {
  dryRun: boolean;
  /** Rows of each kind echoed back in `sample`. Default 5. */
  sampleSize?: number;
}

const uniq = <T,>(xs: (T | null | undefined)[]) => [...new Set(xs.filter((x): x is T => x !== null && x !== undefined))];

export async function runListingSync(deps: ListingSyncDeps, opts: ListingSyncOptions) {
  const now = deps.now?.() ?? new Date();
  const sampleSize = opts.sampleSize ?? 5;
  const t0 = Date.now();

  const fetched = await deps.fetchListings();
  const t1 = Date.now();

  const existing = await deps.repo.getMirror(deps.environment);
  const cards = await deps.repo.getOwnerCards({
    skus: uniq(fetched.listings.map((l) => l.sku)),
    ids: uniq(existing.map((r) => r.card_id)),
  });
  const plan = planListingSync({ fetched: fetched.listings, complete: fetched.complete, existing, cards });
  const t2 = Date.now();

  let endedMarked = 0;
  if (!opts.dryRun) {
    const env = deps.environment;
    const bulk = [...plan.inserts, ...plan.updates.filter((u) => u.matchedBy === "listing_id").map((u) => u.row)];
    if (bulk.length) await deps.repo.upsertByListing(env, bulk, now);
    for (const u of plan.updates.filter((x) => x.matchedBy === "sku")) await deps.repo.updateById(env, u.id, u.row, now);
    if (plan.unchanged.length) await deps.repo.touchSeen(env, plan.unchanged, now);
    if (plan.endedCandidates.length && !plan.endedRefused) {
      endedMarked = await deps.repo.markEnded(env, plan.endedCandidates.map((c) => c.id));
    }
  }
  const t3 = Date.now();

  return {
    dry_run: opts.dryRun,
    environment: deps.environment,
    run_at: now.toISOString(),
    complete: fetched.complete,
    counts: {
      fetched_inventory: fetched.fetched.inventory,
      fetched_trading: fetched.fetched.trading,
      ...plan.counts,
      ended_marked: endedMarked,
    },
    ended_refused: plan.endedRefused,
    wrote: !opts.dryRun,
    sample: {
      inserts: plan.inserts.slice(0, sampleSize).map((r) => ({ listing_id: r.listing_id, sku: r.sku, title: r.title, price: r.price, source: r.source, card_id: r.card_id })),
      updates: plan.updates.slice(0, sampleSize).map((u) => ({ id: u.id, listing_id: u.row.listing_id, changed: u.changed })),
      ended_candidates: plan.endedCandidates.slice(0, sampleSize),
      flags: plan.flags.slice(0, sampleSize),
    },
    durations_ms: { fetch: t1 - t0, plan: t2 - t1, write: t3 - t2 },
  };
}

export type ListingSyncResult = Awaited<ReturnType<typeof runListingSync>>;

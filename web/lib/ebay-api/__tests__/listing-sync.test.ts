import { describe, expect, it, vi } from "vitest";
import type { Listing } from "../listings";
import { planListingSync } from "../listing-sync/plan";
import { runListingSync, type ListingSyncRepo } from "../listing-sync/run";
import { readSyncedListings, supabaseListingSyncRepo } from "../listing-sync/supabase-repo";
import type { MirrorRow, OwnerCard } from "../listing-sync/types";
import { fakeSupabase, type Row } from "./fake-supabase";

const OWNER = "aaaaaaaa-0000-0000-0000-00000000000a";
const OTHER = "bbbbbbbb-0000-0000-0000-00000000000b";

const L = (o: Partial<Listing> & { listing_id: string }): Listing => ({
  sources: ["trading"], offer_id: null, sku: null, title: `t ${o.listing_id}`, price: "1.00", currency: "USD",
  quantity_available: 1, status: "ACTIVE", url: `https://www.ebay.com/itm/${o.listing_id}`, watch_count: 0,
  listed_at: "2026-11-01T00:00:00.000Z", ...o,
});
const M = (o: Partial<MirrorRow> & { id: number }): MirrorRow => ({
  listing_id: null, offer_id: null, sku: null, card_id: null, title: null, price: null, currency: "USD",
  quantity_available: 1, watch_count: 0, listed_at: "2026-11-01T00:00:00+00:00", url: null, source: "trading",
  status: "published", ...o,
});
const C = (o: Partial<OwnerCard> & { id: number }): OwnerCard => ({ sku: null, title: "card", category: "business", status: "listed", ...o });

describe("planListingSync", () => {
  it("adds new listings, updates changed ones, leaves identical ones unchanged", () => {
    const same = L({ listing_id: "236000000001", title: "same", price: "3.00", url: "u1" });
    const plan = planListingSync({
      complete: true,
      fetched: [same, L({ listing_id: "236000000002", price: "1.50", watch_count: 4 }), L({ listing_id: "236000000003" })],
      existing: [
        M({ id: 1, listing_id: "236000000001", title: "same", price: "3.00", url: "u1" }),
        M({ id: 2, listing_id: "236000000002", title: "t 236000000002", price: "1.00", url: "https://www.ebay.com/itm/236000000002" }),
      ],
      cards: [],
    });
    expect(plan.inserts.map((r) => r.listing_id)).toEqual(["236000000003"]);
    expect(plan.updates).toEqual([expect.objectContaining({ id: 2, matchedBy: "listing_id", changed: ["price", "watch_count"] })]);
    expect(plan.unchanged).toEqual([1]);
    expect(plan.counts).toMatchObject({ active: 3, inserts: 1, updates: 1, unchanged: 1, legacy_without_offer: 3, source_trading: 3 });
  });

  it("timestamps compare by instant and prices by cents (no spurious updates)", () => {
    const plan = planListingSync({
      complete: true,
      fetched: [L({ listing_id: "1", price: "5", listed_at: "2026-11-01T00:00:00.000Z", url: "u" })],
      existing: [M({ id: 1, listing_id: "1", title: "t 1", price: "5.00", listed_at: "2026-11-01T00:00:00+00:00", url: "u" })],
      cards: [],
    });
    expect(plan.unchanged).toEqual([1]);
  });

  it("marks ended candidates when the fetch is complete and non-empty", () => {
    const plan = planListingSync({
      complete: true,
      fetched: [L({ listing_id: "1" })],
      existing: [M({ id: 1, listing_id: "1" }), M({ id: 2, listing_id: "2", title: "gone" }), M({ id: 3, listing_id: "3", status: "ended" }), M({ id: 4, sku: "U", status: "unpublished" })],
      cards: [],
    });
    expect(plan.endedCandidates).toEqual([{ id: 2, listing_id: "2", title: "gone" }]);
    expect(plan.endedRefused).toBeNull();
  });

  it("REFUSES to mark anything ended when eBay returns zero active listings", () => {
    const plan = planListingSync({ complete: true, fetched: [], existing: [M({ id: 1, listing_id: "1" }), M({ id: 2, listing_id: "2" })], cards: [] });
    expect(plan.endedCandidates).toHaveLength(2);
    expect(plan.endedRefused).toBe("empty_fetch");
  });

  it("refuses ended marking when not every page was read", () => {
    const plan = planListingSync({ complete: false, fetched: [L({ listing_id: "1" })], existing: [M({ id: 2, listing_id: "2" })], cards: [] });
    expect(plan.endedRefused).toBe("incomplete_fetch");
  });

  it("links cards by SKU for the owner, pc included and counted", () => {
    const plan = planListingSync({
      complete: true,
      fetched: [L({ listing_id: "1", sku: "BIZ" }), L({ listing_id: "2", sku: "PC" }), L({ listing_id: "3", sku: "NOCARD" })],
      existing: [],
      cards: [C({ id: 10, sku: "BIZ" }), C({ id: 11, sku: "PC", category: "pc", status: "held" })],
    });
    expect(plan.inserts.map((r) => [r.listing_id, r.card_id])).toEqual([["1", 10], ["2", 11], ["3", null]]);
    expect(plan.counts).toMatchObject({ linked: 2, unlinked: 1, pc_linked: 1 });
    expect(plan.flags).toContainEqual({ listing_id: "2", flag: "pc_linked", detail: "11" });
  });

  it("an ambiguous SKU (two active listings) links neither, writes the SKU once, and is flagged", () => {
    const plan = planListingSync({
      complete: true,
      fetched: [L({ listing_id: "1", sku: "DUP" }), L({ listing_id: "2", sku: "DUP" })],
      existing: [],
      cards: [C({ id: 10, sku: "DUP" })],
    });
    expect(plan.inserts.map((r) => r.card_id)).toEqual([null, null]);
    expect(plan.inserts.map((r) => r.sku)).toEqual(["DUP", null]);
    expect(plan.counts).toMatchObject({ ambiguous_sku: 2, sku_conflicts: 1, linked: 0 });
  });

  it("keeps an existing card link when the listing has no SKU match", () => {
    const plan = planListingSync({
      complete: true, fetched: [L({ listing_id: "1" })], existing: [M({ id: 1, listing_id: "1", card_id: 10, title: "t 1", price: "1.00", url: "https://www.ebay.com/itm/1" })],
      cards: [C({ id: 10 })],
    });
    expect(plan.unchanged).toEqual([1]);
    expect(plan.counts.linked).toBe(1);
  });

  it("relinks a SKU row whose old listing is gone (relist), rather than inserting a colliding SKU", () => {
    const plan = planListingSync({
      complete: true,
      fetched: [L({ listing_id: "NEW1", sku: "S1", sources: ["inventory", "trading"], offer_id: "77" })],
      existing: [M({ id: 5, listing_id: "OLD1", sku: "S1", offer_id: "77" })],
      cards: [],
    });
    expect(plan.inserts).toHaveLength(0);
    expect(plan.updates[0]).toMatchObject({ id: 5, matchedBy: "sku", row: { listing_id: "NEW1", source: "both" } });
    expect(plan.updates[0].changed[0]).toBe("listing_id");
    expect(plan.endedCandidates).toHaveLength(0);
  });

  it("skips non-active and id-less listings", () => {
    const plan = planListingSync({
      complete: true,
      fetched: [L({ listing_id: "1", status: "UNPUBLISHED" }), { ...L({ listing_id: "x" }), listing_id: null }],
      existing: [], cards: [],
    });
    expect(plan.counts).toMatchObject({ fetched: 2, active: 0, not_active: 1, skipped_no_listing_id: 1 });
  });
});

function memRepo(existing: MirrorRow[] = [], cards: OwnerCard[] = []) {
  const calls: string[] = [];
  const repo: ListingSyncRepo = {
    getMirror: async () => existing,
    getOwnerCards: async () => cards,
    upsertByListing: vi.fn(async () => { calls.push("upsert"); }),
    updateById: vi.fn(async () => { calls.push("updateById"); }),
    touchSeen: vi.fn(async () => { calls.push("touch"); }),
    markEnded: vi.fn(async (_e, ids: number[]) => { calls.push("ended"); return ids.length; }),
  };
  return { repo, calls };
}

describe("runListingSync", () => {
  const fetched = (ls: Listing[], complete = true) => async () => ({ listings: ls, complete, fetched: { inventory: 0, trading: ls.length } });

  it("dry run writes nothing at all", async () => {
    const { repo, calls } = memRepo([M({ id: 1, listing_id: "1" }), M({ id: 2, listing_id: "gone" })]);
    const out = await runListingSync({ environment: "production", repo, fetchListings: fetched([L({ listing_id: "1", price: "9.00" }), L({ listing_id: "3" })]) }, { dryRun: true });
    expect(calls).toEqual([]);
    expect(out).toMatchObject({ dry_run: true, wrote: false, counts: { inserts: 1, updates: 1, ended_candidates: 1, ended_marked: 0 } });
    expect(out.sample.inserts[0]).toMatchObject({ listing_id: "3" });
  });

  it("apply writes inserts/updates in bulk, relinks by id, touches unchanged, marks ended", async () => {
    const { repo, calls } = memRepo([
      M({ id: 1, listing_id: "1", title: "t 1", price: "1.00", url: "https://www.ebay.com/itm/1" }),
      M({ id: 2, listing_id: "2" }),
      M({ id: 3, listing_id: "OLD", sku: "S" }),
      M({ id: 4, listing_id: "gone" }),
    ]);
    const out = await runListingSync({ environment: "production", repo,
      fetchListings: fetched([L({ listing_id: "1" }), L({ listing_id: "2", price: "4.00" }), L({ listing_id: "NEW", sku: "S" }), L({ listing_id: "5" })]) }, { dryRun: false });
    expect(calls).toEqual(["upsert", "updateById", "touch", "ended"]);
    expect((repo.upsertByListing as ReturnType<typeof vi.fn>).mock.calls[0][1].map((r: { listing_id: string }) => r.listing_id)).toEqual(["5", "2"]);
    expect(out.counts).toMatchObject({ ended_marked: 1 });
  });

  it("apply with an empty eBay read marks nothing ended and says why", async () => {
    const { repo, calls } = memRepo([M({ id: 1, listing_id: "1" })]);
    const out = await runListingSync({ environment: "production", repo, fetchListings: fetched([]) }, { dryRun: false });
    expect(calls).not.toContain("ended");
    expect(out.ended_refused).toBe("empty_fetch");
  });

  it("an eBay fetch error propagates and nothing is written", async () => {
    const { repo, calls } = memRepo();
    await expect(runListingSync({ environment: "production", repo, fetchListings: async () => { throw new Error("eBay down"); } }, { dryRun: false })).rejects.toThrow("eBay down");
    expect(calls).toEqual([]);
  });
});

describe("supabaseListingSyncRepo", () => {
  const env = { OWNER_USER_ID: OWNER };
  const seed = (): Record<string, Row[]> => ({
    ebay_listings: [
      { id: 1, environment: "production", listing_id: "1", sku: null, price: 2.5, status: "published", card_id: null },
      { id: 2, environment: "sandbox", listing_id: "1", sku: null, price: 9, status: "published", card_id: null },
    ],
    cards: [
      { id: 10, user_id: OWNER, sku: "PC", title: "pc", category: "pc", status: "held" },
      { id: 11, user_id: OTHER, sku: "PC", title: "other's", category: "pc", status: "held" },
    ],
  });

  it("reads the mirror for one environment, money as cents strings", async () => {
    const f = fakeSupabase(seed());
    const rows = await supabaseListingSyncRepo(f.db, env).getMirror("production");
    expect(rows).toEqual([expect.objectContaining({ id: 1, price: "2.50" })]);
  });

  it("reads the OWNER's cards only, pc included", async () => {
    const f = fakeSupabase(seed());
    const cards = await supabaseListingSyncRepo(f.db, env).getOwnerCards({ skus: ["PC"], ids: [] });
    expect(cards.map((c) => c.id)).toEqual([10]);
  });

  it("writes only ebay_listings, upserts on (environment, listing_id), and bounds every update", async () => {
    const f = fakeSupabase(seed());
    const repo = supabaseListingSyncRepo(f.db, env);
    const w = { listing_id: "9", offer_id: null, sku: null, card_id: null, title: "x", price: "1.00", currency: "USD",
      quantity_available: 1, watch_count: 0, listed_at: null, url: null, source: "trading" as const, status: "published" as const };
    const now = new Date("2026-11-28T00:00:00Z");
    await repo.upsertByListing("production", [w], now);
    await repo.updateById("production", 1, w, now);
    await repo.touchSeen("production", [1], now);
    expect(await repo.markEnded("production", [1, 2])).toBe(1); // id 2 is sandbox: untouched
    expect(new Set(f.writes.map((x) => x.table))).toEqual(new Set(["ebay_listings"]));
    expect(f.writes[0]).toMatchObject({ op: "upsert", onConflict: "environment,listing_id" });
    expect(f.writes[0].rows![0]).toMatchObject({ environment: "production", listing_id: "9", last_seen_at: now.toISOString() });
    for (const u of f.writes.filter((x) => x.op === "update")) {
      expect(u.filters).toContainEqual(["eq", "environment", "production"]);
      expect(u.filters!.some(([op, c]) => c === "id" && (op === "eq" || op === "in"))).toBe(true);
    }
    expect(f.tables.ebay_listings.find((r) => r.id === 2)!.status).toBe("published");
  });

  it("readSyncedListings joins the card and the open action", async () => {
    const t = seed();
    t.ebay_listings[0].card_id = 10;
    t.listing_actions = [
      { id: 50, environment: "production", listing_id: "1", action: "end", status: "proposed", batch_id: "b" },
      { id: 49, environment: "production", listing_id: "1", action: "end", status: "cancelled", batch_id: "a" },
    ];
    const f = fakeSupabase(t);
    const out = await readSyncedListings(f.db, "production", { status: "published", limit: 10, offset: 0 }, env);
    expect(out).toMatchObject({ total: 1, listings: [{ listing_id: "1", price: "2.50",
      card: { id: 10, category: "pc" }, open_action: { id: 50, action: "end", status: "proposed" } }] });
    expect(f.writes).toEqual([]);
  });
});

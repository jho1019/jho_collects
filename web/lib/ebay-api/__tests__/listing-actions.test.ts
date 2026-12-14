import { afterEach, describe, expect, it, vi } from "vitest";
import { PROPOSE_MAX, proposeActions, proposerFrom } from "../listing-actions/propose";
import { CARD_113, IMAGES_113 } from "./fixtures/card-113";
import { buildCardListing } from "../card-listing/builder";
import { listingPayloadHash, shortHash } from "../card-listing/hash";
import { resolvePolicies } from "../policies";
import { supabaseActionsRepo } from "../listing-actions/supabase-repo";
import { fakeSupabase, type FakeOptions, type Row } from "./fake-supabase";

// Proposing never touches eBay. The global fetch is spied on in every test
// and must never be called; the propose module has no fetch or EbayRest.

const OWNER = "aaaaaaaa-0000-0000-0000-00000000000a";
const OTHER = "bbbbbbbb-0000-0000-0000-00000000000b";
const BATCH = "11111111-1111-4111-8111-111111111111";
const env = { OWNER_USER_ID: OWNER };

function seed(): Record<string, Row[]> {
  return {
    ebay_listings: [
      { id: 1, environment: "production", listing_id: "236000000001", offer_id: null, sku: null, card_id: null, title: "bulk $1 card", price: 1.0, currency: "USD", source: "trading", status: "published", watch_count: 0, last_seen_at: "2026-11-28T00:00:00Z" },
      { id: 2, environment: "production", listing_id: "236000000002", offer_id: "77", sku: "BIZ", card_id: 10, title: "wemby", price: 45, currency: "USD", source: "both", status: "published", watch_count: 3, last_seen_at: null },
      { id: 3, environment: "production", listing_id: "236000000003", offer_id: null, sku: "LINKPC", card_id: 12, title: "ohtani pc", price: 20, currency: "USD", source: "trading", status: "published", watch_count: 1, last_seen_at: null },
    ],
    cards: [
      { id: 10, user_id: OWNER, sku: "BIZ", title: "wemby rookie", category: "business", status: "listed" },
      { id: 11, user_id: OWNER, sku: "PC", title: "kobe orange", category: "pc", status: "held" },
      { id: 12, user_id: OWNER, sku: null, title: "ohtani pc", category: "pc", status: "held" },
      { id: 13, user_id: OTHER, sku: "SHARED", title: "B's pc", category: "pc", status: "held" },
    ],
    listing_actions: [],
  };
}

function setup(tables = seed(), rejectInsert?: FakeOptions["rejectInsert"]) {
  const f = fakeSupabase(tables, { rejectInsert });
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("eBay must not be called"); });
  const deps = { environment: "production" as const, repo: supabaseActionsRepo(f.db, env), proposer: "bowser", newBatchId: () => BATCH, now: () => new Date("2026-11-28T12:00:00Z") };
  return { f, fetchSpy, deps };
}

afterEach(() => vi.restoreAllMocks());

describe("proposeActions", () => {
  it("creates end proposals for legacy listings with a preview, as status proposed, and never calls eBay", async () => {
    const { f, fetchSpy, deps } = setup();
    const out = await proposeActions(deps, { actions: [
      { action: "end", listing_id: "236000000001", reason: "$1 box" },
      { action: "end", listing_id: 236999999999, reason: "not mirrored yet" },
    ] });
    expect(out.summary).toEqual({ received: 2, created: 2, duplicate: 0, blocked_by_pc: 0, invalid: 0 });
    expect(out.batch_id).toBe(BATCH);
    const rows = f.tables.listing_actions;
    expect(rows.map((r) => [r.status, r.action, r.listing_id, r.proposed_by, r.batch_id, r.user_id])).toEqual([
      ["proposed", "end", "236000000001", "bowser", BATCH, OWNER],
      ["proposed", "end", "236999999999", "bowser", BATCH, OWNER],
    ]);
    expect(rows[0].params).toEqual({ ending_reason: "NotAvailable" });
    const p0 = out.results[0] as unknown as { preview: Record<string, unknown> };
    expect(p0.preview).toMatchObject({ executes: false, listing_kind: "legacy", card_match: "none", pc: false,
      listing: { title: "bulk $1 card", price: "1.00", source: "trading" }, change: { ending_reason: "NotAvailable" } });
    expect(String(p0.preview.ebay_call)).toMatch(/Trading API EndItems/);
    expect((out.results[1] as { preview: { flags: string[] } }).preview.flags).toContain("not_in_mirror");
    expect(fetchSpy).not.toHaveBeenCalled();
    // Only listing_actions was written; nothing else.
    expect(f.writes.map((w) => `${w.op}:${w.table}`)).toEqual(["insert:listing_actions"]);
  });

  it("resolves the target from the mirror (sku -> listing_id, offer_id) and picks the Inventory call", async () => {
    const { f, deps } = setup();
    const out = await proposeActions(deps, { actions: [{ action: "reprice", sku: "BIZ", reason: "3 lower BINs", params: { new_price: 39.5 } }] });
    expect(out.summary.created).toBe(1);
    expect(f.tables.listing_actions[0]).toMatchObject({ listing_id: "236000000002", offer_id: "77", sku: "BIZ", card_id: 10, params: { new_price: "39.50" } });
    expect((out.results[0] as unknown as { preview: Record<string, unknown> }).preview).toMatchObject({
      listing_kind: "inventory", card_match: "sku", change: { old_price: "45.00", new_price: "39.50" } });
  });

  it("blocks reprice of a pc card (by card_id, by sku, by listing link) and inserts nothing", async () => {
    const { f, deps } = setup();
    const out = await proposeActions(deps, { actions: [
      { action: "reprice", listing_id: "236000000001", card_id: 11, reason: "r", params: { new_price: "5" } },
      { action: "reprice", sku: "PC", reason: "r", params: { new_price: "5" } },
      { action: "reprice", listing_id: "236000000003", reason: "r", params: { new_price: "5" } },
    ] });
    expect(out.results.map((r) => r.status)).toEqual(["blocked_by_pc", "blocked_by_pc", "blocked_by_pc"]);
    expect(f.tables.listing_actions).toHaveLength(0);
  });

  it("allows ending a pc card's listing, flagged", async () => {
    const { deps } = setup();
    const out = await proposeActions(deps, { actions: [{ action: "end", listing_id: "236000000003", reason: "protect pc" }] });
    expect(out.results[0]).toMatchObject({ status: "created", preview: { pc: true, card_match: "listing_link", flags: expect.arrayContaining(["pc_card_end_allowed"]) } });
  });

  it("another user's card is not matched by sku; an unknown card_id is invalid", async () => {
    const { deps } = setup();
    const out = await proposeActions(deps, { actions: [
      { action: "reprice", sku: "SHARED", reason: "r", params: { new_price: "2" } },
      { action: "end", listing_id: "236000000001", card_id: 13, reason: "r" },
    ] });
    expect(out.results[0]).toMatchObject({ status: "created", preview: { card_match: "none", pc: false } });
    expect(out.results[1]).toMatchObject({ status: "invalid", error: { code: "card_not_found" } });
  });

  it("dedupes against open actions and within the request; terminal actions do not block", async () => {
    const t = seed();
    t.listing_actions = [
      { id: 500, environment: "production", action: "end", listing_id: "236000000001", offer_id: null, sku: null, status: "approved" },
      { id: 501, environment: "production", action: "end", listing_id: "236000000002", offer_id: null, sku: null, status: "cancelled" },
    ];
    const { deps } = setup(t);
    const out = await proposeActions(deps, { actions: [
      { action: "end", listing_id: "236000000001", reason: "r" },
      { action: "end", listing_id: "236000000002", reason: "r" },
      { action: "end", sku: "BIZ", reason: "same listing by sku" },
    ] });
    expect(out.results.map((r) => r.status)).toEqual(["duplicate", "created", "duplicate"]);
    expect(out.results[0]).toMatchObject({ existing_id: 500 });
  });

  it("falls back to per-row inserts when the database refuses one (race on the open index, DB PC guard)", async () => {
    const { f, deps } = setup(seed(), (_t, row) =>
      row.listing_id === "236000000001" ? { code: "23505", message: "duplicate key value violates unique constraint \"listing_actions_open_uniq\"" }
        : row.listing_id === "236000000005" ? { code: "23514", message: "card 99 is personal collection (category pc): it cannot be the target of reprice" } : null);
    const out = await proposeActions(deps, { actions: [
      { action: "end", listing_id: "236000000001", reason: "r" },
      { action: "end", listing_id: "236000000004", reason: "r" },
      { action: "reprice", listing_id: "236000000005", reason: "r", params: { new_price: "1" } },
    ] });
    expect(out.results.map((r) => r.status)).toEqual(["duplicate", "created", "blocked_by_pc"]);
    expect(f.tables.listing_actions).toHaveLength(1);
  });

  it("validates items: unknown fields (incl. status/approved_by), actions, ids, reasons, params", async () => {
    const { f, deps } = setup();
    const out = await proposeActions(deps, { actions: [
      { action: "end", listing_id: "236000000001", reason: "r", status: "approved" },
      { action: "end", listing_id: "236000000001", reason: "r", approved_by: "johnny", approval_ref: "x" },
      { action: "relist", listing_id: "236000000001", reason: "r" },
      { action: "create", sku: "X", reason: "r" },
      { action: "delete", listing_id: "1", reason: "r" },
      { action: "end", reason: "no target" },
      { action: "end", listing_id: "12; drop", reason: "r" },
      { action: "end", listing_id: "1", reason: "  " },
      { action: "end", listing_id: "1", reason: "r", params: { ending_reason: "Because" } },
      { action: "reprice", listing_id: "1", reason: "r" },
      { action: "reprice", listing_id: "1", reason: "r", params: { new_price: "1.234" } },
      { action: "reprice", listing_id: "1", reason: "r", params: { new_price: "0" } },
      { action: "reprice", listing_id: "1", reason: "r", params: { new_price: "2", extra: 1 } },
      { action: "end", sku: "has space", reason: "r" },
      { action: "end", listing_id: "1", reason: "r", card_id: -1 },
      "not an object",
    ] });
    const codes = out.results.map((r) => (r.status === "invalid" ? r.error.code : r.status));
    expect(codes).toEqual([
      "unknown_field", "unknown_field", "unsupported_action", "invalid_target", "invalid_action", "missing_target",
      "invalid_listing_id", "invalid_reason", "invalid_params", "invalid_price", "invalid_price", "invalid_price",
      "invalid_params", "invalid_sku", "invalid_card_id", "invalid_item",
    ]);
    expect((out.results[0] as { error: { message: string } }).error.message).toMatch(/Bowser Jr/);
    expect(f.tables.listing_actions).toHaveLength(0);
  });

  it("rejects a malformed body: empty, over the cap, bad batch_id, unknown top-level field", async () => {
    const { deps } = setup();
    await expect(proposeActions(deps, {})).rejects.toMatchObject({ status: 400, code: "invalid_body" });
    await expect(proposeActions(deps, { actions: [] })).rejects.toMatchObject({ code: "invalid_body" });
    const many = Array.from({ length: PROPOSE_MAX + 1 }, (_, i) => ({ action: "end", listing_id: String(i + 1), reason: "r" }));
    await expect(proposeActions(deps, { actions: many })).rejects.toMatchObject({ code: "too_many_actions" });
    await expect(proposeActions(deps, { actions: [{}], batch_id: "nope" })).rejects.toMatchObject({ code: "invalid_batch_id" });
    await expect(proposeActions(deps, { actions: [{}], status: "approved" })).rejects.toMatchObject({ code: "unknown_field" });
  });

  it("accepts 133 items in one call (the first takedown batch) under a caller batch_id", async () => {
    const { f, fetchSpy, deps } = setup();
    const actions = Array.from({ length: 133 }, (_, i) => ({ action: "end", listing_id: String(237000000000 + i), reason: "$1 box takedown" }));
    const out = await proposeActions(deps, { actions, batch_id: "22222222-2222-4222-8222-222222222222" });
    expect(out.summary.created).toBe(133);
    expect(new Set(f.tables.listing_actions.map((r) => r.batch_id))).toEqual(new Set(["22222222-2222-4222-8222-222222222222"]));
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("proposeActions — create (card -> new listing)", () => {
  // TEST PRICE — a placeholder, NOT the real listing price for card 113.
  const TEST_PRICE = "1.23";

  function createSeed(): Record<string, Row[]> {
    const t = seed();
    t.cards.push({ ...CARD_113, user_id: OWNER });
    t.cards.push({ ...CARD_113, id: 114, sku: null, title: "pc manning", category: "pc", user_id: OWNER });
    t.cards.push({ ...CARD_113, id: 115, sport: null, title: "no sport", user_id: OWNER });
    t.card_primary_images = IMAGES_113.map((i) => ({ ...i, user_id: OWNER }));
    t.ebay_config = [
      { environment: "production", key: "payment_policy_id", value: "222" },
      { environment: "production", key: "return_policy_id", value: "333" },
      { environment: "sandbox", key: "fulfillment_policy_id", value: "999" },
    ];
    return t;
  }

  it("accepts a create for a card: proposed, preview with payloads + preview_text, sku NOT persisted, no eBay", async () => {
    const { f, fetchSpy, deps } = setup(createSeed());
    const out = await proposeActions({ ...deps, env: { EBAY_MERCHANT_LOCATION_KEY: "home" } }, { actions: [
      { action: "create", card_id: 113, reason: "list the Manning", params: { price: TEST_PRICE } },
    ] });
    expect(out.summary).toEqual({ received: 1, created: 1, duplicate: 0, blocked_by_pc: 0, invalid: 0 });
    const row = f.tables.listing_actions[0];
    expect(row).toMatchObject({ action: "create", status: "proposed", card_id: 113, sku: null, listing_id: null, offer_id: null,
      params: { price: "1.23", payload_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } });
    // The stored hash is exactly what the executor recomputes from the same card, photos and policies.
    const policies = await resolvePolicies({ overrides: {}, env: { EBAY_MERCHANT_LOCATION_KEY: "home" },
      config: { payment_policy_id: "222", return_policy_id: "333" }, lookup: null });
    const expected = listingPayloadHash(buildCardListing({ card: CARD_113, images: IMAGES_113, price: TEST_PRICE, policies, marketplaceId: "EBAY_US" }));
    expect((row.params as Record<string, unknown>).payload_hash).toBe(expected);
    expect(JSON.stringify(row.params).length).toBeLessThan(4096);
    const res = out.results[0] as unknown as { id: number; preview_text: string; preview: Record<string, unknown> & { create: Record<string, unknown>; flags: string[] } };
    expect(res.preview.create).toMatchObject({
      sku: "card-113", sku_source: "generated", title: "1998 Bowman Chrome #1 Peyton Manning PSA 10", price: "1.23", photo_count: 2,
      policies: [
        { name: "fulfillment", id: null, source: "unset" }, { name: "payment", id: "222", source: "config" },
        { name: "return", id: "333", source: "config" }, { name: "location", id: "home", source: "env" },
      ],
      errors: [expect.objectContaining({ code: "missing_config", missing: ["fulfillment"] })],
      payloads: { offer: { pricingSummary: { price: { value: "1.23", currency: "USD" } }, categoryId: "261328" } },
    });
    expect(res.preview.flags).toEqual(expect.arrayContaining(["missing_config", "sku_generated_at_execution"]));
    expect(res.preview_text).toMatch(new RegExp(`^eBay CREATE proposal #${res.id} `));
    expect(res.preview_text).toContain("fulfillment: MISSING");
    expect(res.preview_text).toContain("generated; written to cards.sku only when the create executes");
    expect(res.preview.preview_text).toContain("Photos:    2");
    expect(res.preview.create.payload_hash).toBe(expected);
    expect(res.preview_text).toContain(`Approval: payload ${shortHash(expected)}`);
    expect(JSON.stringify(row.preview).length).toBeLessThan(14_000);
    // cards.sku untouched; only listing_actions written.
    expect(f.tables.cards.find((c) => c.id === 113)!.sku).toBeNull();
    expect(f.writes.map((w) => `${w.op}:${w.table}`)).toEqual(["insert:listing_actions"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("requires and validates params.price; takes card_id only", async () => {
    const { f, deps } = setup(createSeed());
    const out = await proposeActions(deps, { actions: [
      { action: "create", card_id: 113, reason: "r" },
      { action: "create", card_id: 113, reason: "r", params: { price: "0" } },
      { action: "create", card_id: 113, reason: "r", params: { price: "1.234" } },
      { action: "create", card_id: 113, reason: "r", params: { price: TEST_PRICE, est_value: "800" } },
      { action: "create", reason: "r", params: { price: TEST_PRICE } },
      { action: "create", card_id: 113, listing_id: "1", reason: "r", params: { price: TEST_PRICE } },
      { action: "create", card_id: 999, reason: "r", params: { price: TEST_PRICE } },
      { action: "create", card_id: 115, reason: "r", params: { price: TEST_PRICE } },
      { action: "publish", card_id: 113, reason: "r", params: { price: TEST_PRICE } },
    ] });
    expect(out.results.map((r) => (r.status === "invalid" ? r.error.code : r.status))).toEqual([
      "invalid_params", "invalid_price", "invalid_price", "invalid_params", "invalid_card_id", "invalid_target",
      "card_not_found", "card_not_listable", "invalid_params",
    ]);
    expect((out.results[7] as { error: { message: string } }).error.message).toMatch(/no sport/);
    expect(f.tables.listing_actions).toHaveLength(0);
  });

  it("blocks a pc card", async () => {
    const { f, deps } = setup(createSeed());
    const out = await proposeActions(deps, { actions: [
      { action: "create", card_id: 114, reason: "r", params: { price: TEST_PRICE } },
      { action: "publish", card_id: 114, reason: "r" },
    ] });
    expect(out.results.map((r) => r.status)).toEqual(["blocked_by_pc", "blocked_by_pc"]);
    expect(f.tables.listing_actions).toHaveLength(0);
  });

  it("dedupes open creates per card (open in the DB, or twice in one request); a terminal one does not block", async () => {
    const t = createSeed();
    t.listing_actions.push({ id: 50, environment: "production", action: "create", listing_id: null, offer_id: null, sku: null, card_id: 113, status: "approved" });
    const { f, deps } = setup(t);
    const out = await proposeActions(deps, { actions: [{ action: "create", card_id: 113, reason: "r", params: { price: TEST_PRICE } }] });
    expect(out.results[0]).toMatchObject({ status: "duplicate", existing_id: 50 });

    t.listing_actions[0].status = "failed";
    const again = await proposeActions(deps, { actions: [
      { action: "create", card_id: 113, reason: "r", params: { price: TEST_PRICE } },
      { action: "create", card_id: 113, reason: "r", params: { price: "2.00" } },
      { action: "publish", card_id: 113, reason: "second OK" },
    ] });
    expect(again.results.map((r) => r.status)).toEqual(["created", "duplicate", "created"]);
    expect(f.tables.listing_actions.filter((r) => r.status === "proposed").map((r) => r.action)).toEqual(["create", "publish"]);
  });
});

describe("proposerFrom", () => {
  it("sanitises x-actor and defaults to agent", () => {
    expect(proposerFrom(new Headers({ "x-actor": "bowser" }))).toBe("bowser");
    expect(proposerFrom(new Headers({ "x-actor": "bo<w>ser; drop" }))).toBe("bowserdrop");
    expect(proposerFrom(new Headers())).toBe("agent");
  });
});

describe("phase-2 executor limits (constants only; no executor exists)", () => {
  it("defaults to 10 per run, never more than 25", async () => {
    const { EXECUTOR_MAX_PER_RUN, EXECUTOR_HARD_MAX_PER_RUN, TRADING_END_ITEMS_MAX, executorCap } = await import("../listing-actions/limits");
    expect([EXECUTOR_MAX_PER_RUN, EXECUTOR_HARD_MAX_PER_RUN, TRADING_END_ITEMS_MAX]).toEqual([10, 25, 10]);
    expect([executorCap(), executorCap(0), executorCap(3), executorCap(25), executorCap(1000), executorCap(2.5)]).toEqual([10, 10, 3, 25, 25, 10]);
    // 133 takedown rows at the default cap = 14 runs, each one EndItems call.
    expect(Math.ceil(133 / EXECUTOR_MAX_PER_RUN)).toBe(14);
  });
});

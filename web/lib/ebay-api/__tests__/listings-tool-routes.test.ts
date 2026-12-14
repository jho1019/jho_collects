import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeSupabase, type Row } from "./fake-supabase";

// Route-level tests for the listings tool, phase 1:
//   POST /api/ebay/listings/sync    (dry_run defaults to TRUE)
//   GET  /api/ebay/listings/synced
//   POST /api/ebay/actions          (propose; never calls eBay)
//   GET  /api/ebay/actions
// plus a static guard: no route approves or executes a listing action, and
// nothing in the repo builds a Trading write call.

const KEY = "test-key-0123456789abcdef";
const OWNER = "aaaaaaaa-0000-0000-0000-00000000000a";
const WEB = join(__dirname, "..", "..", "..");
const API_DIR = join(WEB, "app", "api", "ebay");

const state = vi.hoisted(() => ({
  db: null as unknown,
  syncCalls: [] as string[],
  syncInput: { listings: [] as unknown[], existing: [] as unknown[] },
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => (state.db as { db: unknown }).db }));
vi.mock("@/lib/ebay-api/context", () => ({
  ebayContext: () => ({}),
  listingSyncDeps: () => ({
    environment: "production",
    fetchListings: async () => ({ listings: state.syncInput.listings, complete: true, fetched: { inventory: 0, trading: state.syncInput.listings.length } }),
    repo: {
      getMirror: async () => state.syncInput.existing,
      getOwnerCards: async () => [],
      upsertByListing: async () => { state.syncCalls.push("upsert"); },
      updateById: async () => { state.syncCalls.push("updateById"); },
      touchSeen: async () => { state.syncCalls.push("touch"); },
      markEnded: async (_e: string, ids: number[]) => { state.syncCalls.push("ended"); return ids.length; },
    },
  }),
}));

type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
const load = async (rel: string) => (await import(join(API_DIR, rel))) as Record<string, Handler>;
const call = (h: Handler, url: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  h(new NextRequest(`http://localhost${url}`, {
    method: init.method ?? "GET",
    headers: { "x-api-key": KEY, "content-type": "application/json", ...init.headers },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  }), { params: Promise.resolve({}) });

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  process.env.SHOTIME_API_KEY = KEY;
  process.env.OWNER_USER_ID = OWNER;
  state.syncCalls = [];
  state.syncInput = {
    listings: [{ sources: ["trading"], listing_id: "236000000001", offer_id: null, sku: null, title: "t", price: "1.00", currency: "USD", quantity_available: 1, status: "ACTIVE", url: null, watch_count: 0, listed_at: null }],
    existing: [],
  };
  const tables: Record<string, Row[]> = {
    ebay_listings: [{ id: 1, environment: "production", listing_id: "236000000001", offer_id: null, sku: null, card_id: null, title: "bulk", price: 1, currency: "USD", source: "trading", status: "published", watch_count: 0, last_seen_at: null }],
    cards: [],
    listing_actions: [],
    listing_action_batches: [{ batch_id: "b1", environment: "production", total: 1, proposed: 1, last_at: "2026-11-28T00:00:00Z" }],
  };
  state.db = fakeSupabase(tables);
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no network in tests"); });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SHOTIME_API_KEY;
  delete process.env.OWNER_USER_ID;
});

const fake = () => state.db as ReturnType<typeof fakeSupabase>;

describe("auth", () => {
  for (const [rel, methods] of [["listings/sync/route.ts", ["POST"]], ["listings/synced/route.ts", ["GET"]], ["actions/route.ts", ["GET", "POST"]]] as const) {
    it(`${rel}: 401 without a key, 503 (fail closed) when SHOTIME_API_KEY is unset`, async () => {
      const mod = await load(rel);
      for (const m of methods) {
        const r1 = await mod[m](new NextRequest(`http://localhost/x`, { method: m }), { params: Promise.resolve({}) });
        expect(r1.status).toBe(401);
        delete process.env.SHOTIME_API_KEY;
        const r2 = await call(mod[m], "/x", { method: m, body: m === "POST" ? { actions: [] } : undefined });
        expect(r2.status).toBe(503);
        process.env.SHOTIME_API_KEY = KEY;
      }
      expect(fake().writes).toEqual([]);
      expect(state.syncCalls).toEqual([]);
    });
  }
});

describe("POST /listings/sync", () => {
  it("defaults to a dry run: nothing written", async () => {
    const { POST } = await load("listings/sync/route.ts");
    const res = await call(POST, "/api/ebay/listings/sync", { method: "POST" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toMatchObject({ dry_run: true, wrote: false, counts: { inserts: 1 } });
    expect(state.syncCalls).toEqual([]);
  });

  it("writes only with an explicit dry_run=false", async () => {
    const { POST } = await load("listings/sync/route.ts");
    const res = await call(POST, "/api/ebay/listings/sync?dry_run=false", { method: "POST" });
    expect((await res.json()).dry_run).toBe(false);
    expect(state.syncCalls).toEqual(["upsert"]);
  });

  it("rejects a garbled dry_run instead of guessing", async () => {
    const { POST } = await load("listings/sync/route.ts");
    const res = await call(POST, "/api/ebay/listings/sync?dry_run=maybe", { method: "POST" });
    expect(res.status).toBe(400);
    expect(state.syncCalls).toEqual([]);
  });
});

describe("GET /listings/synced", () => {
  it("returns the mirror page shape", async () => {
    const { GET } = await load("listings/synced/route.ts");
    const body = await (await call(GET, "/api/ebay/listings/synced?limit=10")).json();
    expect(body).toMatchObject({ environment: "production", status: "published", total: 1, limit: 10, offset: 0,
      listings: [{ listing_id: "236000000001", price: "1.00", card: null, open_action: null }] });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("400 on a bad status", async () => {
    const { GET } = await load("listings/synced/route.ts");
    expect((await call(GET, "/api/ebay/listings/synced?status=sold")).status).toBe(400);
  });
});

describe("POST /actions (propose)", () => {
  it("creates proposals, forces status proposed, records x-actor, never calls eBay", async () => {
    const { POST } = await load("actions/route.ts");
    const res = await call(POST, "/api/ebay/actions", { method: "POST", headers: { "x-actor": "bowser" },
      body: { actions: [{ action: "end", listing_id: "236000000001", reason: "$1 box" }, { action: "end", listing_id: "236000000001", reason: "dup" }] } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary).toMatchObject({ created: 1, duplicate: 1 });
    expect(body.batch_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(fake().tables.listing_actions).toEqual([expect.objectContaining({ status: "proposed", proposed_by: "bowser", user_id: OWNER })]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("an item asking for status approved is refused, not honoured", async () => {
    const { POST } = await load("actions/route.ts");
    const body = await (await call(POST, "/api/ebay/actions", { method: "POST",
      body: { actions: [{ action: "end", listing_id: "236000000001", reason: "r", status: "approved", approved_by: "johnny", approval_ref: "x" }] } })).json();
    expect(body.results[0]).toMatchObject({ status: "invalid", error: { code: "unknown_field" } });
    expect(fake().tables.listing_actions).toHaveLength(0);
  });

  it("400 on a non-object body", async () => {
    const { POST } = await load("actions/route.ts");
    const res = await POST(new NextRequest("http://localhost/api/ebay/actions", { method: "POST", headers: { "x-api-key": KEY }, body: "[1]" }), { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
  });
});

describe("GET /actions", () => {
  it("lists actions with filters, and the batch rollup", async () => {
    fake().tables.listing_actions.push({ id: 7, environment: "production", status: "proposed", action: "end", batch_id: "b1" },
      { id: 8, environment: "production", status: "cancelled", action: "end", batch_id: "b1" });
    const { GET } = await load("actions/route.ts");
    const list = await (await call(GET, "/api/ebay/actions?status=proposed")).json();
    expect(list).toMatchObject({ total: 1, actions: [{ id: 7 }] });
    const batches = await (await call(GET, "/api/ebay/actions?view=batches")).json();
    expect(batches).toMatchObject({ batches: [{ batch_id: "b1", total: 1 }] });
    expect((await call(GET, "/api/ebay/actions?status=done")).status).toBe(400);
    expect((await call(GET, "/api/ebay/actions?batch_id=nope")).status).toBe(400);
    expect(fake().writes).toEqual([]);
  });
});

// ---------------------------------------------------------------- static guard

function files(dir: string, pred: (f: string) => boolean): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (f === "node_modules" || f === ".next" || f === "__tests__") return [];
    return statSync(p).isDirectory() ? files(p, pred) : pred(f) ? [p] : [];
  });
}

describe("no route approves or executes a listing action; nothing builds an eBay write for the queue", () => {
  const routes = files(API_DIR, (f) => f === "route.ts");
  const libSrc = files(join(WEB, "lib"), (f) => /\.(ts|mts|mjs)$/.test(f));
  const all = [...routes, ...libSrc, ...files(join(WEB, "scripts"), (f) => /\.(ts|mjs)$/.test(f))];
  const read = (p: string) => readFileSync(p, "utf8");
  // The ONE executor (schema/035, card create + publish): server-side module,
  // its Supabase/eBay wiring, and the CLI. Never reachable from a route.
  const EXECUTOR = new Set([
    join(WEB, "lib", "ebay-api", "listing-actions", "create-executor.ts"),
    join(WEB, "lib", "ebay-api", "listing-actions", "executor-repo.ts"),
    join(WEB, "scripts", "ebay-listing-execute.ts"),
  ]);
  const notExecutor = (p: string) => !EXECUTOR.has(p);

  it("only the executor modules claim / finish listing actions; no route imports them", () => {
    const IMPORTS_EXECUTOR = /(from|import\()\s*["'][^"']*(create-executor|executor-repo|ebay-listing-execute)["']/;
    for (const p of [...routes, ...libSrc.filter(notExecutor)]) expect(read(p), relative(WEB, p)).not.toMatch(IMPORTS_EXECUTOR);
    // The create path has no publish call: publishOffer appears only in the publish half and the wiring.
    const exec = read(join(WEB, "lib", "ebay-api", "listing-actions", "create-executor.ts"));
    const createFn = exec.slice(exec.indexOf("export async function executeCreate"), exec.indexOf("export async function executePublish"));
    expect(createFn).not.toMatch(/publishOffer|bulkPublishOffers|\/publish/);
  });

  it("no source sets a listing action to approved / executing / succeeded / failed, or calls the executor functions", () => {
    const bad: string[] = [];
    for (const p of all.filter(notExecutor)) {
      const s = read(p);
      if (/listing_action_(claim|finish)/.test(s)) bad.push(`${relative(WEB, p)}: executor function`);
      // Only files that touch the queue: price.ts' own price_changes audit rows legitimately say "succeeded".
      if (/listing_actions/.test(s) && /status\s*:\s*["'](approved|executing|succeeded|failed)["']/.test(s)) bad.push(`${relative(WEB, p)}: status literal`);
      if (/from\(\s*["']listing_actions["']\s*\)[\s\S]{0,300}?\.(update|upsert|delete)\(/.test(s)) bad.push(`${relative(WEB, p)}: writes listing_actions other than insert`);
    }
    expect(bad).toEqual([]);
  });

  it("no source builds a Trading write call (EndItem(s), Revise*, Relist*, Add*Item)", () => {
    const WRITE_CALLS = /(EndItems?|ReviseFixedPriceItem|ReviseItem|ReviseInventoryStatus|RelistFixedPriceItem|RelistItem|AddFixedPriceItem|AddItems?|VerifyAddItem)Request\b|x-ebay-api-call-name["']?\s*:\s*["'](?!GetMyeBaySelling["'])/;
    const bad = all.filter((p) => WRITE_CALLS.test(read(p))).map((p) => relative(WEB, p));
    expect(bad).toEqual([]);
  });

  it("the new phase-1 modules import nothing that writes to eBay", () => {
    const newMods = [
      ...files(join(WEB, "lib", "ebay-api", "listing-actions"), (f) => f.endsWith(".ts")).filter(notExecutor),
      ...files(join(WEB, "lib", "ebay-api", "listing-sync"), (f) => f.endsWith(".ts")),
      join(API_DIR, "actions", "route.ts"), join(API_DIR, "listings", "sync", "route.ts"), join(API_DIR, "listings", "synced", "route.ts"),
    ];
    const WRITERS = /\b(withdrawOffer|updateOfferPrice|updatePrice|endListing|bulkCreateOffers|bulkPublishOffers|createOrReplaceInventoryItems|importCdp|runImport)\b|from\s+["'][^"']*\/(cdp\/import|inventory)["']/;
    expect(newMods.filter((p) => WRITERS.test(read(p))).map((p) => relative(WEB, p))).toEqual([]);
    // The propose path has no network client at all.
    for (const p of [...files(join(WEB, "lib", "ebay-api", "listing-actions"), (f) => f.endsWith(".ts")).filter(notExecutor), join(API_DIR, "actions", "route.ts")]) {
      expect(read(p), relative(WEB, p)).not.toMatch(/\bfetch\(|EbayRest|ebayContext|userToken/);
    }
  });

  it("the actions route exports only GET and POST, and no approve/execute route exists", async () => {
    const mod = await load("actions/route.ts");
    expect(Object.keys(mod).filter((k) => /^(GET|POST|PUT|PATCH|DELETE)$/.test(k)).sort()).toEqual(["GET", "POST"]);
    const names = routes.map((p) => relative(API_DIR, p));
    expect(names.filter((n) => /approve|execut|claim|finish|run-actions/i.test(n))).toEqual([]);
  });
});

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb } from "./fake-db";

// Route-level: /api/buying/comps GET + POST through apiRoute (x-api-key),
// with the service-role client replaced by the in-memory fake.

const KEY = "test-key-buying-0123456789";
const state = vi.hoisted(() => ({ db: null as unknown, calls: 0 }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => { state.calls++; return (state.db as { db: unknown }).db; },
}));

const { GET, POST } = await import("@/app/api/buying/comps/route");

const seed = () => ({
  buying_list: [{ id: 7, user_id: "u-1", title: "Yamamoto PSA 10", purpose: "pc", status: "hunting", max_price: "238.00", set_name: "Sapphire", card_number: "1", notion_page_id: "np-1" }],
  comps: [{ id: 1, user_id: "u-1", buying_list_id: 7, price: "200.00", source: "manual", observed_on: "2026-12-01", notes: null, created_at: "2026-12-01T00:00:00Z" }] as Record<string, unknown>[],
});

const req = (url: string, init: { method?: string; body?: string; key?: string | null } = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.key !== null) headers["x-api-key"] = init.key ?? KEY;
  return new NextRequest(`http://localhost${url}`, { method: init.method ?? "GET", headers, body: init.body });
};
const post = (body: unknown, key?: string | null) =>
  POST(req("/api/buying/comps", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), key }), undefined as never);
const get = (qs: string, key?: string | null) => GET(req(`/api/buying/comps${qs}`, { key }), undefined as never);

beforeEach(() => {
  process.env.SHOTIME_API_KEY = KEY;
  state.db = fakeDb(seed());
  state.calls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no network in tests"); });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SHOTIME_API_KEY;
});

describe("auth", () => {
  it("503 when SHOTIME_API_KEY is unset (fail closed), before touching the DB", async () => {
    delete process.env.SHOTIME_API_KEY;
    expect((await get("?buying_list_id=7")).status).toBe(503);
    expect((await post({ buying_list_id: 7, comp_price: 5 })).status).toBe(503);
    expect(state.calls).toBe(0);
  });
  it("503 when SHOTIME_API_KEY is blank", async () => {
    process.env.SHOTIME_API_KEY = "   ";
    expect((await get("?buying_list_id=7")).status).toBe(503);
  });
  it("401 with a wrong or missing key", async () => {
    expect((await get("?buying_list_id=7", "wrong")).status).toBe(401);
    expect((await get("?buying_list_id=7", null)).status).toBe(401);
    expect((await post({ buying_list_id: 7, comp_price: 5 }, "wrong")).status).toBe(401);
    expect(state.calls).toBe(0);
  });
});

describe("GET", () => {
  it("200 with target + comps, no-store, no user_id", async () => {
    const r = await get("?buying_list_id=7");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = await r.json();
    expect(body.target).toMatchObject({ id: 7, max_price: 238, notion_page_id: "np-1" });
    expect(body.comps.map((c: { id: number }) => c.id)).toEqual([1]);
    expect(JSON.stringify(body)).not.toContain("user_id");
  });
  it("400 invalid_param", async () => {
    const r = await get("?buying_list_id=abc");
    expect(r.status).toBe(400);
    expect((await r.json()).error.code).toBe("invalid_param");
    expect((await get("")).status).toBe(400);
  });
  it("404 not_found", async () => {
    const r = await get("?notion_page_id=nope");
    expect(r.status).toBe(404);
    expect((await r.json()).error.code).toBe("not_found");
  });
  it("409 migration_required pre-036", async () => {
    state.db = fakeDb(seed(), { migrated: false });
    const r = await get("?notion_page_id=np-1");
    expect(r.status).toBe(409);
    expect((await r.json()).error.code).toBe("migration_required");
  });
});

describe("POST", () => {
  it("201 inserted, then 200 updated for the same day", async () => {
    const a = await post({ buying_list_id: 7, comp_price: 250, observed_on: "2026-12-20", max_buy_price: 175 });
    expect(a.status).toBe(201);
    const ab = await a.json();
    expect(ab).toMatchObject({ action: "inserted", target_id: 7, comp: { price: 250, max_buy_price: 175, source: "pricecharting" } });
    expect(ab.comp).not.toHaveProperty("user_id");
    const b = await post({ buying_list_id: 7, comp_price: 260, observed_on: "2026-12-20" });
    expect(b.status).toBe(200);
    expect(await b.json()).toMatchObject({ action: "updated", comp: { id: ab.comp.id, price: 260 } });
  });
  it("400 invalid_json for bad JSON / non-object bodies", async () => {
    for (const body of ["{not json", "[1,2]", "null", "42", '"s"', ""]) {
      const r = await post(body);
      expect(r.status, body).toBe(400);
      expect((await r.json()).error.code, body).toBe("invalid_json");
    }
    expect(state.calls).toBe(0);
  });
  it("400 invalid_body with field detail", async () => {
    const r = await post({ buying_list_id: 7, comp_price: "45" });
    expect(r.status).toBe(400);
    expect(await r.json()).toMatchObject({ error: { code: "invalid_body", details: { field: "comp_price" } } });
  });
  it("409 pre-036 when max_buy_price is sent", async () => {
    state.db = fakeDb(seed(), { migrated: false });
    const r = await post({ buying_list_id: 7, comp_price: 5, max_buy_price: 3 });
    expect(r.status).toBe(409);
  });
  it("500 db_error hides details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.db = fakeDb(seed(), { failInsertOnce: { code: "XX000", message: "internal secret" } });
    const r = await post({ buying_list_id: 7, comp_price: 5 });
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toContain("secret");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb } from "@/lib/buying/__tests__/fake-db";

// Server actions for /buying, with the cookie-bound Supabase client and
// next/cache replaced.
const state = vi.hoisted(() => ({ db: null as unknown, revalidated: [] as string[], clients: 0 }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => { state.clients++; return (state.db as { db: unknown }).db; },
}));
vi.mock("next/cache", () => ({ revalidatePath: (p: string) => { state.revalidated.push(p); } }));

const { addComp, getCompHistory } = await import("../actions");

const rows = () => ({
  comps: [
    { id: 1, buying_list_id: 7, price: "10.00", source: "manual", observed_on: "2026-12-01", notes: null, created_at: "2026-12-01T00:00:00Z", max_buy_price: "8.00", source_url: "https://pc.com" },
    { id: 2, buying_list_id: 7, price: "12.00", source: "manual", observed_on: "2026-12-02", notes: null, created_at: "2026-12-02T00:00:00Z" },
    { id: 3, buying_list_id: 8, price: "1.00", source: "manual", observed_on: "2026-12-03", notes: null, created_at: "2026-12-03T00:00:00Z" },
  ] as Record<string, unknown>[],
});

let f: ReturnType<typeof fakeDb>;
beforeEach(() => {
  f = fakeDb(rows());
  state.db = f;
  state.revalidated = [];
  state.clients = 0;
});

describe("addComp", () => {
  it("inserts exactly { buying_list_id, price (rounded), source: 'manual' } — no 036 columns", async () => {
    expect(await addComp(7, 12.345)).toEqual({});
    const ins = f.log.filter((l) => l.op === "insert");
    expect(ins).toHaveLength(1);
    expect(ins[0].table).toBe("comps");
    expect(ins[0].payload).toEqual({ buying_list_id: 7, price: Math.round(12.345 * 100) / 100, source: "manual" });
    expect(state.revalidated).toEqual(["/buying"]);
  });
  it("rounds to cents", async () => {
    await addComp(7, 45.678);
    expect(f.log.find((l) => l.op === "insert")!.payload!.price).toBe(45.68);
  });
  it("works pre-036 (payload names no 036 column)", async () => {
    f = fakeDb(rows(), { migrated: false });
    state.db = f;
    expect(await addComp(7, 20)).toEqual({});
  });
  it("rejects invalid prices without touching the DB", async () => {
    for (const p of [0, -1, NaN, Infinity, -Infinity, 1e8, 1e9]) {
      expect((await addComp(7, p)).error, String(p)).toBe("Enter a price above $0.");
    }
    expect(state.clients).toBe(0);
    expect(f.log).toHaveLength(0);
    expect(state.revalidated).toEqual([]);
  });
  it("returns the DB error and does not revalidate", async () => {
    f = fakeDb(rows(), { failInsertOnce: { code: "42501", message: "new row violates row-level security policy" } });
    state.db = f;
    expect(await addComp(7, 5)).toEqual({ error: "new row violates row-level security policy" });
    expect(state.revalidated).toEqual([]);
  });
  // numeric(10,2) max is 99,999,999.99; 99,999,999.996 rounds to
  // 100,000,000.00, so the bound is checked after rounding.
  it("rejects a price that rounds up to 1e8", async () => {
    expect((await addComp(7, 99_999_999.996)).error).toBeDefined();
  });
});

describe("getCompHistory", () => {
  it("returns that item's comps newest first with 036 fields", async () => {
    const out = await getCompHistory(7);
    expect(out.map((c) => c.id)).toEqual([2, 1]);
    expect(out[1]).toMatchObject({ price: 10, max_buy_price: 8, source_url: "https://pc.com" });
  });
  it("falls back on 42703 to base columns (036 fields null)", async () => {
    f = fakeDb(rows(), { migrated: false });
    state.db = f;
    const out = await getCompHistory(7);
    expect(out.map((c) => c.id)).toEqual([2, 1]);
    expect(out.every((c) => c.max_buy_price === null && c.source_url === null)).toBe(true);
    expect(f.log).toHaveLength(2);
    expect(f.log[0].cols).toContain("max_buy_price");
    expect(f.log[1].cols).not.toContain("max_buy_price");
  });
  it("swallows other errors into []", async () => {
    state.db = { db: { from: () => { throw new Error("down"); } } };
    expect(await getCompHistory(7)).toEqual([]);
  });
});

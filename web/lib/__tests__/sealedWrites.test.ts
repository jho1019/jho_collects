import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import {
  createSealedLot,
  deleteSealedLot,
  deleteSealedUnit,
  sellSealedLot,
  updateSealedLot,
  updateSealedUnit,
} from "../sealedWrites";

// ------------------------------------------------------------- fake client
// An in-memory stand-in for the slice of supabase-js the data layer uses:
// from(t).select/insert/update/delete with eq/in/order, .maybeSingle(), and
// rpc(). Every call is logged so tests can assert what was sent.

type Row = Record<string, unknown>;
type Call = { table: string; op: string; payload?: unknown; filters: [string, string, unknown][] };
type RpcHandler = (args: Row, db: Record<string, Row[]>) => { data?: unknown; error?: { code?: string; message: string } };

function fakeClient(seed: Record<string, Row[]> = {}, rpcs: Record<string, RpcHandler> = {}) {
  const db: Record<string, Row[]> = { sealed_products: [], transactions: [], ...seed };
  const calls: Call[] = [];
  const rpcCalls: { fn: string; args: Row }[] = [];
  let nextId = 100;

  class Q {
    private filters: [string, string, unknown][] = [];
    private single = false;
    constructor(private table: string, private op: string, private payload?: unknown) {}
    select() {
      return this;
    }
    eq(c: string, v: unknown) {
      this.filters.push([c, "eq", v]);
      return this;
    }
    in(c: string, v: unknown[]) {
      this.filters.push([c, "in", v]);
      return this;
    }
    order() {
      return this;
    }
    maybeSingle() {
      this.single = true;
      return this;
    }
    private match(r: Row) {
      return this.filters.every(([c, op, v]) => (op === "eq" ? r[c] === v : (v as unknown[]).includes(r[c])));
    }
    private run() {
      calls.push({ table: this.table, op: this.op, payload: this.payload, filters: this.filters });
      const t = (db[this.table] ??= []);
      let out: Row[];
      if (this.op === "insert") {
        out = (this.payload as Row[]).map((r) => ({ id: nextId++, ...r }));
        t.push(...out);
      } else if (this.op === "update") {
        out = t.filter((r) => this.match(r));
        for (const r of out) Object.assign(r, this.payload as Row);
      } else if (this.op === "delete") {
        out = t.filter((r) => this.match(r));
        db[this.table] = t.filter((r) => !this.match(r));
      } else {
        out = t.filter((r) => this.match(r));
      }
      out = out.map((r) => ({ ...r }));
      return { data: this.single ? (out[0] ?? null) : out, error: null };
    }
    then<A>(ok: (v: { data: unknown; error: null }) => A) {
      return Promise.resolve(this.run()).then(ok);
    }
  }

  const client = {
    from: (table: string) => ({
      select: () => new Q(table, "select"),
      insert: (rows: Row[]) => new Q(table, "insert", rows),
      update: (u: Row) => new Q(table, "update", u),
      delete: () => new Q(table, "delete"),
    }),
    rpc: async (fn: string, args: Row) => {
      rpcCalls.push({ fn, args });
      const h = rpcs[fn];
      if (!h) return { data: null, error: { message: `no rpc ${fn}` } };
      const r = h(args, db);
      return { data: r.data ?? null, error: r.error ?? null };
    },
  };
  return { client: client as unknown as SupabaseClient, db, calls, rpcCalls };
}

/** sell_sealed_lot as 028 defines it: one sale row, units flipped to sold. */
const sellLot: RpcHandler = (a, db) => {
  const units = db.sealed_products
    .filter((u) => u.lot_id === a.p_lot_id && (u.status === "held" || u.status === "listed"))
    .slice(0, a.p_qty as number);
  const txn = { id: 9000 + db.transactions.length, type: "sale", qty: a.p_qty, item_amount: a.p_item_amount };
  db.transactions.push(txn);
  for (const u of units) Object.assign(u, { status: "sold", sale_transaction_id: txn.id, exited_on: a.p_occurred_on });
  return { data: txn.id };
};

const TODAY = "2026-12-05";
const input = {
  product_name: "2025 Prizm Basketball Hobby",
  product_type: "hobby",
  qty: 3,
  cost_per_unit: "64.99",
  acquired_on: "2026-11-20",
};
const ops = (calls: Call[], op: string, table = "sealed_products") => calls.filter((c) => c.op === op && c.table === table);

// ------------------------------------------------------------------ create
describe("createSealedLot", () => {
  it("qty 3 sends ONE insert of 3 rows sharing one lot_id", async () => {
    const f = fakeClient();
    const r = await createSealedLot(f.client, input, TODAY);
    expect(r.ok).toBe(true);
    const inserts = ops(f.calls, "insert");
    expect(inserts).toHaveLength(1);
    const rows = inserts[0].payload as Row[];
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((x) => x.lot_id)).size).toBe(1);
    expect(rows[0].lot_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(rows.every((x) => x.acquisition_cost === "64.99" && x.status === "held")).toBe(true);
    expect(f.rpcCalls).toHaveLength(0);
    expect(r.ok && r.units).toHaveLength(3);
  });

  it("a single unit still gets a lot_id; est stamps manual + today", async () => {
    const f = fakeClient();
    await createSealedLot(f.client, { ...input, qty: 1, est_value: "80" }, TODAY);
    const [row] = ops(f.calls, "insert")[0].payload as Row[];
    expect(row.lot_id).toBeTruthy();
    expect(row).toMatchObject({ est_value: "80.00", est_value_source: "manual", est_valued_on: TODAY });
  });

  it("listed and opened rows carry their own fields", async () => {
    const f = fakeClient();
    await createSealedLot(f.client, { ...input, qty: 1, status: "listed", list_price: "99", list_channel: "ebay" }, TODAY);
    await createSealedLot(f.client, { ...input, qty: 1, status: "opened" }, TODAY);
    const [listed, opened] = ops(f.calls, "insert").map((c) => (c.payload as Row[])[0]);
    expect(listed).toMatchObject({ status: "listed", list_price: "99.00", listed_on: TODAY, list_channel: "ebay" });
    expect(opened).toMatchObject({ status: "opened", opened_on: TODAY });
    expect(opened).not.toHaveProperty("list_price");
  });

  it("sold: inserted held, then ONE sell_sealed_lot with the exact lot amount", async () => {
    const f = fakeClient({}, { sell_sealed_lot: sellLot });
    const r = await createSealedLot(
      f.client,
      { ...input, qty: 3, cost_per_unit: "10", status: "sold", sold_price: "33.33", sold_platform: "ebay", sold_on: "2026-12-01" },
      TODAY,
    );
    expect(r.ok).toBe(true);
    expect((ops(f.calls, "insert")[0].payload as Row[]).every((x) => x.status === "held")).toBe(true);
    expect(f.rpcCalls).toHaveLength(1);
    const { fn, args } = f.rpcCalls[0];
    expect(fn).toBe("sell_sealed_lot");
    expect(args).toMatchObject({ p_qty: 3, p_item_amount: "99.99", p_platform: "ebay", p_occurred_on: "2026-12-01" });
    expect(args.p_lot_id).toBe((ops(f.calls, "insert")[0].payload as Row[])[0].lot_id);
    expect(f.db.transactions).toHaveLength(1);
    expect(r.ok && r.units.every((u) => u.status === "sold" && u.sale_transaction_id === 9000)).toBe(true);
    expect(r.ok && r.sale_transaction_id).toBe(9000);
  });

  it("2 x 64.99 sold at 100 each sends 200.00", async () => {
    const f = fakeClient({}, { sell_sealed_lot: sellLot });
    await createSealedLot(f.client, { ...input, qty: 2, status: "sold", sold_price: "100", sold_platform: "collx" }, TODAY);
    expect(f.rpcCalls[0].args).toMatchObject({ p_qty: 2, p_item_amount: "200.00", p_platform: "collx" });
  });

  it("rpc failure deletes the just-inserted rows", async () => {
    const f = fakeClient({}, { sell_sealed_lot: () => ({ error: { code: "P0001", message: "boom" } }) });
    const r = await createSealedLot(f.client, { ...input, status: "sold", sold_price: "5", sold_platform: "ebay" }, TODAY);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/boom/);
    const dels = ops(f.calls, "delete");
    expect(dels).toHaveLength(1);
    const insertedIds = f.calls.find((c) => c.op === "insert")!.payload as Row[];
    expect(dels[0].filters[0][1]).toBe("in");
    expect((dels[0].filters[0][2] as number[]).length).toBe(insertedIds.length);
    expect(f.db.sealed_products).toHaveLength(0);
    expect(f.calls.some((c) => c.table === "transactions")).toBe(false);
  });

  it("invalid input writes nothing", async () => {
    const f = fakeClient();
    const r = await createSealedLot(f.client, { ...input, qty: 0 }, TODAY);
    expect(!r.ok && r.errors?.qty).toBeTruthy();
    expect(f.calls).toHaveLength(0);
  });
});

// ------------------------------------------------------------- unit edit
const LOT = "11111111-2222-4333-8444-555555555555";
const unitRow = (o: Row = {}): Row => ({
  id: 1,
  lot_id: LOT,
  product_name: "Prizm Hobby",
  year: "2025",
  manufacturer: "Panini",
  sport: "basketball",
  product_type: "hobby",
  category: "business",
  intent: null,
  status: "held",
  acquisition_cost: "64.99",
  acquired_on: "2026-11-20",
  est_value: null,
  est_value_source: null,
  est_valued_on: null,
  location: "Shelf A",
  notes: null,
  list_price: null,
  list_channel: null,
  listed_on: null,
  sale_transaction_id: null,
  exited_on: null,
  opened_on: null,
  ...o,
});

describe("updateSealedUnit", () => {
  it("reads first, then writes only the changed columns", async () => {
    const f = fakeClient({ sealed_products: [unitRow()] });
    const r = await updateSealedUnit(f.client, 1, { est_value: "120", location: "Shelf A", notes: "" }, TODAY);
    expect(r.ok).toBe(true);
    expect(f.calls[0].op).toBe("select");
    const ups = ops(f.calls, "update");
    expect(ups).toHaveLength(1);
    expect(ups[0].payload).toEqual({ est_value: "120.00", est_value_source: "manual", est_valued_on: TODAY });
    expect(ups[0].filters).toEqual([["id", "eq", 1]]);
    expect(r.ok && r.unit.est_value).toBe(12000);
  });

  it("nothing changed writes nothing", async () => {
    const f = fakeClient({ sealed_products: [unitRow()] });
    const r = await updateSealedUnit(f.client, 1, { location: "Shelf A" }, TODAY);
    expect(r).toEqual({ ok: false, error: "Nothing changed." });
    expect(ops(f.calls, "update")).toHaveLength(0);
  });

  it("sold goes through sell_sealed_product, opened through open_sealed_product", async () => {
    const f = fakeClient({ sealed_products: [unitRow(), unitRow({ id: 2 })] }, {
      sell_sealed_product: (a, db) => {
        Object.assign(db.sealed_products.find((u) => u.id === a.p_id)!, { status: "sold", sale_transaction_id: 7 });
        return { data: 7 };
      },
      open_sealed_product: (a, db) => {
        Object.assign(db.sealed_products.find((u) => u.id === a.p_id)!, { status: "opened", opened_on: a.p_opened_on });
        return { data: a.p_id };
      },
    });
    const s = await updateSealedUnit(f.client, 1, { status: "sold", sold_price: "25", sold_platform: "ebay" }, TODAY);
    expect(s.ok && s.unit.status).toBe("sold");
    expect(f.rpcCalls[0]).toEqual({
      fn: "sell_sealed_product",
      args: { p_id: 1, p_item_amount: "25.00", p_platform: "ebay", p_occurred_on: TODAY },
    });
    const o = await updateSealedUnit(f.client, 2, { status: "opened" }, TODAY);
    expect(o.ok && o.unit.opened_on).toBe(TODAY);
    expect(f.rpcCalls[1]).toEqual({ fn: "open_sealed_product", args: { p_id: 2, p_opened_on: TODAY } });
    expect(ops(f.calls, "update")).toHaveLength(0);
  });

  it("a sold unit's status is final", async () => {
    const f = fakeClient({ sealed_products: [unitRow({ status: "sold", sale_transaction_id: 7 })] });
    const r = await updateSealedUnit(f.client, 1, { status: "held" }, TODAY);
    expect(!r.ok && r.errors?.status).toMatch(/final/);
  });

  it("unknown unit", async () => {
    const f = fakeClient();
    expect(await updateSealedUnit(f.client, 5, { notes: "x" }, TODAY)).toEqual({ ok: false, error: "Unit not found." });
  });
});

// -------------------------------------------------------------- lot edit
describe("updateSealedLot", () => {
  const seed = () => [
    unitRow({ id: 1 }),
    unitRow({ id: 2, status: "sold", sale_transaction_id: 7, exited_on: "2026-12-01" }),
    unitRow({ id: 3, lot_id: "99999999-2222-4333-8444-555555555555" }),
  ];

  it("ONE update over the whole lot (sold units too), only changed columns", async () => {
    const f = fakeClient({ sealed_products: seed() });
    const r = await updateSealedLot(f.client, LOT, { product_name: "Prizm Hobby Box", cost_per_unit: "64.99" }, TODAY);
    expect(r.ok).toBe(true);
    const ups = ops(f.calls, "update");
    expect(ups).toHaveLength(1);
    expect(ups[0].payload).toEqual({ product_name: "Prizm Hobby Box" });
    expect(ups[0].filters).toEqual([["lot_id", "eq", LOT]]);
    expect(f.db.sealed_products.filter((u) => u.product_name === "Prizm Hobby Box").map((u) => u.id)).toEqual([1, 2]);
  });

  it("add_units inserts held copies of the lot", async () => {
    const f = fakeClient({ sealed_products: seed() });
    const r = await updateSealedLot(f.client, LOT, { add_units: 2, cost_per_unit: "60" }, TODAY);
    expect(r.ok && r.added).toBe(2);
    const rows = ops(f.calls, "insert")[0].payload as Row[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      lot_id: LOT, status: "held", acquisition_cost: "60.00", product_name: "Prizm Hobby",
      est_value: null, notes: null, intent: null, location: "Shelf A",
    });
    expect(r.ok && r.units).toHaveLength(4);
  });

  it("hide_stock_image goes to every unit; add_units copies it", async () => {
    const f = fakeClient({ sealed_products: seed() });
    const r = await updateSealedLot(f.client, LOT, { hide_stock_image: true, add_units: 1 }, TODAY);
    expect(r.ok).toBe(true);
    const ups = ops(f.calls, "update");
    expect(ups).toHaveLength(1);
    expect(ups[0].payload).toEqual({ hide_stock_image: true });
    expect(ups[0].filters).toEqual([["lot_id", "eq", LOT]]);
    const [added] = ops(f.calls, "insert")[0].payload as Row[];
    expect(added.hide_stock_image).toBe(true);
    expect(r.ok && r.units.every((u) => u.hide_stock_image)).toBe(true);
  });

  it("product_name rename is one UPDATE; the DB trigger (034) re-keys the photo, no app call", async () => {
    const f = fakeClient({ sealed_products: seed() });
    await updateSealedLot(f.client, LOT, { product_name: "Prizm Hobby Box" }, TODAY);
    expect(f.rpcCalls).toHaveLength(0);
    expect(f.calls.every((c) => c.table === "sealed_products")).toBe(true);
  });

  it("rejects an unknown lot", async () => {
    const f = fakeClient({ sealed_products: seed() });
    expect(await updateSealedLot(f.client, "00000000-0000-4000-8000-000000000000", { location: "x" }, TODAY)).toEqual({
      ok: false,
      error: "Lot not found.",
    });
    expect(await updateSealedLot(f.client, "not-a-uuid", { location: "x" }, TODAY)).toEqual({ ok: false, error: "Lot not found." });
    expect(ops(f.calls, "update")).toHaveLength(0);
  });
});

// -------------------------------------------------------------- lot sale
describe("sellSealedLot", () => {
  it("sells every on-hand unit as ONE sale with qty x price", async () => {
    const f = fakeClient(
      { sealed_products: [unitRow({ id: 1 }), unitRow({ id: 2, status: "listed" }), unitRow({ id: 3, status: "opened", opened_on: TODAY })] },
      { sell_sealed_lot: sellLot },
    );
    const r = await sellSealedLot(f.client, LOT, { sold_price: "100", sold_platform: "ebay" }, TODAY);
    expect(r.ok).toBe(true);
    expect(f.rpcCalls).toEqual([
      { fn: "sell_sealed_lot", args: { p_lot_id: LOT, p_qty: 2, p_item_amount: "200.00", p_platform: "ebay", p_occurred_on: TODAY } },
    ]);
    expect(f.db.transactions).toHaveLength(1);
  });

  it("qty above on-hand and a pc lot are refused before any write", async () => {
    const f = fakeClient({ sealed_products: [unitRow()] }, { sell_sealed_lot: sellLot });
    const r = await sellSealedLot(f.client, LOT, { qty: 2, sold_price: "1" }, TODAY);
    expect(!r.ok && r.errors?.qty).toBeTruthy();
    const pc = fakeClient({ sealed_products: [unitRow({ category: "pc" })] }, { sell_sealed_lot: sellLot });
    const p = await sellSealedLot(pc.client, LOT, { sold_price: "1" }, TODAY);
    expect(!p.ok && p.errors?.status).toBeTruthy();
    expect(f.rpcCalls.length + pc.rpcCalls.length).toBe(0);
  });
});

// ---------------------------------------------------------------- delete
describe("delete", () => {
  it("deletes sealed rows only and reports hadSold; transactions untouched", async () => {
    const txns = [{ id: 7, type: "sale" }];
    const f = fakeClient({
      sealed_products: [unitRow({ id: 1 }), unitRow({ id: 2, status: "sold", sale_transaction_id: 7 }), unitRow({ id: 3 })],
      transactions: txns,
    });
    const one = await deleteSealedUnit(f.client, 3);
    expect(one).toEqual({ ok: true, deleted: 1, hadSold: false });
    const lot = await deleteSealedLot(f.client, LOT);
    expect(lot).toEqual({ ok: true, deleted: 2, hadSold: true });
    expect(f.db.sealed_products).toHaveLength(0);
    expect(f.db.transactions).toEqual(txns);
    expect(f.calls.every((c) => c.table === "sealed_products")).toBe(true);
    expect(f.rpcCalls).toHaveLength(0);
  });

  it("unknown unit / lot", async () => {
    const f = fakeClient();
    expect(await deleteSealedUnit(f.client, 4)).toEqual({ ok: false, error: "Unit not found." });
    expect(await deleteSealedLot(f.client, LOT)).toEqual({ ok: false, error: "Lot not found." });
  });
});

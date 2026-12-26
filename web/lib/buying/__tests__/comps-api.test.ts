import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/ebay-api/errors";
import { IMPORT_SOURCES, handleGet, handlePost, parseCompPost, parseCompQuery } from "../comps-api";
import { fakeDb } from "./fake-db";

const NOW = new Date("2026-12-26T07:30:00Z"); // still Dec 25 in LA

function err(fn: () => unknown): ApiError {
  try { fn(); } catch (e) { if (e instanceof ApiError) return e; throw e; }
  throw new Error("did not throw");
}
async function aerr(p: Promise<unknown>): Promise<ApiError> {
  try { await p; } catch (e) { if (e instanceof ApiError) return e; throw e; }
  throw new Error("did not throw");
}

const seed = (migrated = true) => ({
  buying_list: [{ id: 7, user_id: "u-1", title: "Yamamoto PSA 10", purpose: "pc", status: "hunting", max_price: "238.00", set_name: "Sapphire", card_number: "1", ...(migrated ? { notion_page_id: "np-1" } : {}) }],
  comps: [{ id: 1, user_id: "u-1", buying_list_id: 7, price: "200.00", source: "manual", observed_on: "2026-12-01", notes: null, created_at: "2026-12-01T00:00:00Z" }] as Record<string, unknown>[],
});

describe("parseCompPost", () => {
  it("defaults and rounding", () => {
    expect(parseCompPost({ buying_list_id: 7, comp_price: 12.345 }, NOW)).toEqual({
      target: { buying_list_id: 7 }, comp_price: 12.35, observed_on: "2026-12-25", source: "pricecharting",
    });
    const p = parseCompPost({ notion_page_id: " np ", comp_price: 5, source: "  ", notes: "  ", max_buy_price: null, source_url: "https://x.com" }, NOW);
    expect(p).toMatchObject({ target: { notion_page_id: "np" }, source: "pricecharting", notes: null, max_buy_price: null, source_url: "https://x.com" });
  });
  it("rejects bad input", () => {
    const bads: Record<string, unknown>[] = [
      { comp_price: 5 },
      { buying_list_id: 7, notion_page_id: "x", comp_price: 5 },
      { buying_list_id: "7", comp_price: 5 },
      { buying_list_id: 7, comp_price: "5" },
      { buying_list_id: 7, comp_price: 0 },
      { buying_list_id: 7, comp_price: 0.001 },
      { buying_list_id: 7, comp_price: 100_000_000 },
      { buying_list_id: 7, comp_price: Infinity },
      { buying_list_id: 7, comp_price: 5, observed_on: "2026-02-30" },
      { buying_list_id: 7, comp_price: 5, observed_on: "12/25/2026" },
      { buying_list_id: 7, comp_price: 5, max_buy_price: -1 },
      { buying_list_id: 7, comp_price: 5, max_buy_price: "10" },
      { buying_list_id: 7, comp_price: 5, source_url: "javascript:alert(1)" },
      { buying_list_id: 7, comp_price: 5, notes: "x".repeat(2001) },
      { buying_list_id: 7, comp_price: 5, source: 3 },
    ];
    for (const b of bads) expect(err(() => parseCompPost(b, NOW)).status, JSON.stringify(b).slice(0, 80)).toBe(400);
  });
});

describe("parseCompQuery", () => {
  it("needs exactly one key", () => {
    expect(parseCompQuery(new URLSearchParams("buying_list_id=7"))).toEqual({ buying_list_id: 7 });
    expect(parseCompQuery(new URLSearchParams("notion_page_id=abc"))).toEqual({ notion_page_id: "abc" });
    for (const q of ["", "buying_list_id=7&notion_page_id=a", "buying_list_id=0", "buying_list_id=1.5", "buying_list_id=abc"]) {
      expect(err(() => parseCompQuery(new URLSearchParams(q))).status).toBe(400);
    }
  });
});

describe("handleGet", () => {
  it("returns target without user_id", async () => {
    const f = fakeDb(seed());
    const out = await handleGet(f.db, { notion_page_id: "np-1" });
    expect(out.target).toEqual({ id: 7, title: "Yamamoto PSA 10", purpose: "pc", status: "hunting", max_price: 238, set_name: "Sapphire", card_number: "1", notion_page_id: "np-1" });
    expect(out.comps.map((c) => c.id)).toEqual([1]);
    expect(f.log.some((l) => l.table === "buying_targets")).toBe(false);
  });
  it("404 and pre-migration", async () => {
    expect((await aerr(handleGet(fakeDb(seed()).db, { buying_list_id: 99 }))).status).toBe(404);
    const pre = fakeDb(seed(false), { migrated: false });
    expect((await handleGet(pre.db, { buying_list_id: 7 })).target.notion_page_id).toBeNull();
    const e = await aerr(handleGet(pre.db, { notion_page_id: "np-1" }));
    expect([e.status, e.code]).toEqual([409, "migration_required"]);
  });
});

describe("handlePost", () => {
  const input = (over: Record<string, unknown> = {}) => parseCompPost({ buying_list_id: 7, comp_price: 250, observed_on: "2026-12-20", ...over }, NOW);

  it("inserts then updates the same (item, source, day)", async () => {
    const f = fakeDb(seed());
    const a = await handlePost(f.db, input({ max_buy_price: 238, source_url: "https://pc.com/a" }));
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ action: "inserted", target_id: 7, comp: { price: 250, max_buy_price: 238, source: "pricecharting" } });
    expect(f.tables.comps.at(-1)!.user_id).toBe("u-1");
    const b = await handlePost(f.db, input({ comp_price: 260 }));
    expect(b.status).toBe(200);
    expect(b.body.comp).toMatchObject({ id: a.body.comp.id, price: 260, max_buy_price: 238, source_url: "https://pc.com/a" });
    expect(f.tables.comps.length).toBe(2);
    const upd = f.log.find((l) => l.op === "update")!;
    expect(upd.filters!.some(([c]) => c === "id")).toBe(true);
  });

  it("manual always inserts", async () => {
    const f = fakeDb(seed());
    await handlePost(f.db, input({ source: "manual" }));
    await handlePost(f.db, input({ source: "manual" }));
    expect(f.tables.comps.length).toBe(3);
  });

  it("recovers from a 23505 race", async () => {
    const f = fakeDb(seed(), { failInsertOnce: { code: "23505", message: "duplicate key" } });
    // Simulate the concurrent writer's row appearing after our first lookup.
    const realFrom = f.db.from;
    let lookups = 0;
    f.db.from = (t: string) => {
      const q = realFrom(t);
      if (t === "comps") {
        const sel = q.select;
        q.select = (c?: string) => {
          if (c === "id" && ++lookups === 2) f.tables.comps.push({ id: 77, buying_list_id: 7, source: "pricecharting", observed_on: "2026-12-20", price: "1.00", created_at: "x" });
          return sel(c);
        };
      }
      return q;
    };
    const r = await handlePost(f.db, input());
    expect(r.body).toMatchObject({ action: "updated", comp: { id: 77, price: 250 } });
  });

  it("pre-migration: base columns work, 036 fields refused", async () => {
    const f = fakeDb(seed(false), { migrated: false });
    const r = await handlePost(f.db, input({ max_buy_price: null, source_url: null }));
    expect(r.status).toBe(201);
    expect(r.body.comp.max_buy_price).toBeNull();
    const e = await aerr(handlePost(f.db, input({ max_buy_price: 238 })));
    expect([e.status, e.code]).toEqual([409, "migration_required"]);
    const e2 = await aerr(handlePost(f.db, parseCompPost({ notion_page_id: "np-1", comp_price: 5 }, NOW)));
    expect(e2.code).toBe("migration_required");
  });

  it("404 for unknown target", async () => {
    expect((await aerr(handlePost(fakeDb(seed()).db, parseCompPost({ buying_list_id: 9, comp_price: 5 }, NOW)))).status).toBe(404);
  });
});

// ---------------------------------------------------------------- extended

const ok = (b: Record<string, unknown>) => parseCompPost({ buying_list_id: 7, comp_price: 5, ...b }, NOW);
const badField = (b: Record<string, unknown>) => {
  const e = err(() => parseCompPost(b, NOW));
  expect(e.status).toBe(400);
  expect(e.code).toBe("invalid_body");
  return (e.details as { field?: string } | undefined)?.field;
};

describe("parseCompPost matrix", () => {
  it("comp_price", () => {
    for (const v of [0, -1, -0.01, 1e8, 1e9, NaN, Infinity, -Infinity, "45", null, undefined, true, [5], { v: 5 }]) {
      expect(badField({ buying_list_id: 7, comp_price: v }), String(v)).toBe("comp_price");
    }
    expect(ok({ comp_price: 0.005 }).comp_price).toBe(0.01);
    expect(ok({ comp_price: 0.01 }).comp_price).toBe(0.01);
    expect(ok({ comp_price: 99_999_999.99 }).comp_price).toBe(99_999_999.99);
    expect(ok({ comp_price: 394.75 }).comp_price).toBe(394.75);
  });
  // numeric(10,2) tops out at 99,999,999.99: the range is checked AFTER
  // rounding to cents, so a value that rounds up to 100,000,000.00 is a 400.
  it("comp_price that rounds to 1e8 is rejected (numeric(10,2) overflow)", () => {
    expect(badField({ buying_list_id: 7, comp_price: 99_999_999.996 })).toBe("comp_price");
  });
  it("max_buy_price that rounds to 1e8 is rejected (numeric(10,2) overflow)", () => {
    expect(badField({ buying_list_id: 7, comp_price: 5, max_buy_price: 99_999_999.996 })).toBe("max_buy_price");
  });
  it("observed_on", () => {
    for (const v of ["2026-02-30", "2026-2-3", "2026-13-01", "2026-00-01", "2025-02-29", "20261225", "2026-12-25T00:00:00Z", " 2026-12-25", 20261225, ""]) {
      expect(badField({ buying_list_id: 7, comp_price: 5, observed_on: v }), String(v)).toBe("observed_on");
    }
    expect(ok({ observed_on: "2028-02-29" }).observed_on).toBe("2028-02-29");
    expect(ok({}).observed_on).toBe("2026-12-25");
    expect(ok({ observed_on: null }).observed_on).toBe("2026-12-25");
    expect(parseCompPost({ buying_list_id: 7, comp_price: 5 }, new Date("2026-12-26T08:00:00Z")).observed_on).toBe("2026-12-26");
  });
  it("source: default, trimmed, empty -> default, too long / non-string rejected", () => {
    expect(ok({}).source).toBe("pricecharting");
    expect(ok({ source: null }).source).toBe("pricecharting");
    expect(ok({ source: "" }).source).toBe("pricecharting");
    expect(ok({ source: "   " }).source).toBe("pricecharting");
    expect(ok({ source: "  ebay sold  " }).source).toBe("ebay sold");
    expect(ok({ source: "manual" }).source).toBe("manual");
    expect(ok({ source: "x".repeat(100) }).source.length).toBe(100);
    expect(badField({ buying_list_id: 7, comp_price: 5, source: "x".repeat(101) })).toBe("source");
    expect(badField({ buying_list_id: 7, comp_price: 5, source: 3 })).toBe("source");
  });
  it("max_buy_price", () => {
    expect("max_buy_price" in ok({})).toBe(false);
    expect(ok({ max_buy_price: null }).max_buy_price).toBeNull();
    expect(ok({ max_buy_price: 0 }).max_buy_price).toBe(0);
    expect(ok({ max_buy_price: 276.004 }).max_buy_price).toBe(276);
    for (const v of [-1, -0.01, 1e8, NaN, Infinity, "276", true]) {
      expect(badField({ buying_list_id: 7, comp_price: 5, max_buy_price: v }), String(v)).toBe("max_buy_price");
    }
  });
  it("source_url", () => {
    expect("source_url" in ok({})).toBe(false);
    expect(ok({ source_url: null }).source_url).toBeNull();
    expect(ok({ source_url: "   " }).source_url).toBeNull();
    expect(ok({ source_url: " https://pc.com/a " }).source_url).toBe("https://pc.com/a");
    expect(ok({ source_url: "HTTP://pc.com" }).source_url).toBe("HTTP://pc.com");
    for (const v of ["javascript:alert(1)", "data:text/html,x", "ftp://x.com", "pc.com/a", 5, `https://x.com/${"a".repeat(2000)}`]) {
      expect(badField({ buying_list_id: 7, comp_price: 5, source_url: v }), String(v).slice(0, 30)).toBe("source_url");
    }
  });
  it("notes", () => {
    expect("notes" in ok({})).toBe(false);
    expect(ok({ notes: "  hi  " }).notes).toBe("hi");
    expect(ok({ notes: "" }).notes).toBeNull();
    expect(ok({ notes: "   " }).notes).toBeNull();
    expect(ok({ notes: null }).notes).toBeNull();
    expect(ok({ notes: "x".repeat(2000) }).notes!.length).toBe(2000);
    expect(ok({ notes: `  ${"x".repeat(2000)}  ` }).notes!.length).toBe(2000); // limit applies after trim
    expect(badField({ buying_list_id: 7, comp_price: 5, notes: "x".repeat(2001) })).toBe("notes");
    expect(badField({ buying_list_id: 7, comp_price: 5, notes: 5 })).toBe("notes");
  });
  it("target id: exactly one", () => {
    expect(err(() => parseCompPost({ comp_price: 5 }, NOW)).status).toBe(400);
    expect(err(() => parseCompPost({ buying_list_id: 7, notion_page_id: "np", comp_price: 5 }, NOW)).status).toBe(400);
    expect(parseCompPost({ buying_list_id: 7, notion_page_id: null, comp_price: 5 }, NOW).target).toEqual({ buying_list_id: 7 });
    expect(parseCompPost({ buying_list_id: null, notion_page_id: "np", comp_price: 5 }, NOW).target).toEqual({ notion_page_id: "np" });
    for (const v of [0, -1, 1.5, "7", NaN, 2 ** 53]) expect(badField({ buying_list_id: v, comp_price: 5 }), String(v)).toBe("buying_list_id");
    for (const v of ["", "   ", 5, "x".repeat(201)]) expect(badField({ notion_page_id: v, comp_price: 5 }), String(v).slice(0, 10)).toBe("notion_page_id");
  });
  it("ignores unknown keys (user_id cannot be injected)", () => {
    const p = parseCompPost({ buying_list_id: 7, comp_price: 5, user_id: "evil", id: 1 }, NOW);
    expect(p).not.toHaveProperty("user_id");
    expect(p).not.toHaveProperty("id");
  });
});

describe("parseCompQuery matrix", () => {
  it("valid and invalid", () => {
    expect(parseCompQuery(new URLSearchParams("buying_list_id=%207%20"))).toEqual({ buying_list_id: 7 });
    expect(parseCompQuery(new URLSearchParams("notion_page_id=%20abc%20"))).toEqual({ notion_page_id: "abc" });
    expect(parseCompQuery(new URLSearchParams("buying_list_id=7&notion_page_id="))).toEqual({ buying_list_id: 7 });
    for (const q of ["buying_list_id=-1", "buying_list_id=1e3", "buying_list_id=0x10", "buying_list_id=99999999999999999999", `notion_page_id=${"a".repeat(201)}`, "notion_page_id=%20%20"]) {
      const e = err(() => parseCompQuery(new URLSearchParams(q)));
      expect([e.status, e.code], q).toEqual([400, "invalid_param"]);
    }
  });
});

describe("handleGet (extended)", () => {
  it("comps newest first, only that target, no user_id anywhere", async () => {
    const s = seed();
    s.comps.push(
      { id: 2, user_id: "u-1", buying_list_id: 7, price: "210.00", source: "pricecharting", observed_on: "2026-12-20", notes: "n", created_at: "2026-12-20T00:00:00Z", max_buy_price: "150.00", source_url: "https://pc.com" },
      { id: 3, user_id: "u-1", buying_list_id: 7, price: "205.00", source: "manual", observed_on: "2026-12-10", notes: null, created_at: "2026-12-10T00:00:00Z" },
      { id: 4, user_id: "u-2", buying_list_id: 8, price: "1.00", source: "manual", observed_on: "2026-12-24", notes: null, created_at: "2026-12-24T00:00:00Z" },
    );
    const f = fakeDb(s);
    const out = await handleGet(f.db, { buying_list_id: 7 });
    expect(out.comps.map((x) => x.id)).toEqual([2, 3, 1]);
    expect(out.comps[0]).toMatchObject({ price: 210, max_buy_price: 150, source_url: "https://pc.com" });
    expect(JSON.stringify(out)).not.toContain("user_id");
    expect(JSON.stringify(out)).not.toContain("u-1");
    expect(f.log.every((l) => l.table === "buying_list" || l.table === "comps")).toBe(true);
  });
  it("pre-migration notion lookup is 409 migration_required and never retried without the column", async () => {
    const f = fakeDb(seed(false), { migrated: false });
    const e = await aerr(handleGet(f.db, { notion_page_id: "np-1" }));
    expect([e.status, e.code]).toEqual([409, "migration_required"]);
    expect(f.log.length).toBe(1);
  });
  it("unknown notion_page_id -> 404", async () => {
    expect((await aerr(handleGet(fakeDb(seed()).db, { notion_page_id: "nope" }))).status).toBe(404);
  });
});

describe("handlePost (extended)", () => {
  const input = (over: Record<string, unknown> = {}) => parseCompPost({ buying_list_id: 7, comp_price: 250, observed_on: "2026-12-20", ...over }, NOW);

  it("manual: always inserts, even same day; never looks up an existing row", async () => {
    const f = fakeDb(seed());
    const a = await handlePost(f.db, input({ source: "manual" }));
    const b = await handlePost(f.db, input({ source: "manual" }));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.comp.id).not.toBe(b.body.comp.id);
    expect(f.log.filter((l) => l.op === "insert").length).toBe(2);
    expect(f.log.some((l) => l.op === "update")).toBe(false);
    expect(f.log.some((l) => l.table === "comps" && l.cols === "id")).toBe(false);
  });

  it("IMPORT_SOURCES is exactly pricecharting (matches 036's index predicate)", () => {
    expect([...IMPORT_SOURCES]).toEqual(["pricecharting"]);
  });

  it("'ebay sold' is append-only: two same-day comps both insert; never looks up or updates", async () => {
    const f = fakeDb(seed());
    const a = await handlePost(f.db, input({ source: "ebay sold", comp_price: 240 }));
    const b = await handlePost(f.db, input({ source: "ebay sold", comp_price: 255 }));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect([a.body.action, b.body.action]).toEqual(["inserted", "inserted"]);
    expect(a.body.comp.id).not.toBe(b.body.comp.id);
    expect([a.body.comp.price, b.body.comp.price]).toEqual([240, 255]);
    expect(f.log.filter((l) => l.op === "insert").length).toBe(2);
    expect(f.log.some((l) => l.op === "update")).toBe(false);
    expect(f.log.some((l) => l.table === "comps" && l.cols === "id")).toBe(false);
    expect(f.tables.comps.filter((c) => c.source === "ebay sold" && c.observed_on === "2026-12-20").length).toBe(2);
  });

  it("any other non-import source (e.g. '130point') is append-only too", async () => {
    const f = fakeDb(seed());
    const a = await handlePost(f.db, input({ source: "130point" }));
    const b = await handlePost(f.db, input({ source: "130point" }));
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(f.log.some((l) => l.op === "update")).toBe(false);
  });

  it("pricecharting same day updates in place by id; different day or source inserts", async () => {
    const f = fakeDb(seed());
    const a = await handlePost(f.db, input({ notes: "first" }));
    const b = await handlePost(f.db, input({ comp_price: 270 }));
    expect(a.body.comp.source).toBe("pricecharting");
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ action: "updated", comp: { id: a.body.comp.id, price: 270, notes: "first" } });
    const upd = f.log.find((l) => l.op === "update")!;
    expect(upd.filters).toEqual(expect.arrayContaining([["id", a.body.comp.id]]));
    expect(f.tables.comps.filter((c) => c.source === "pricecharting" && c.observed_on === "2026-12-20").length).toBe(1);
    const c2 = await handlePost(f.db, input({ observed_on: "2026-12-21" }));
    expect(c2.status).toBe(201);
    expect(c2.body.comp.id).not.toBe(a.body.comp.id);
    const d = await handlePost(f.db, input({ source: "ebay sold" }));
    expect(d.status).toBe(201);
    expect(f.tables.comps.length).toBe(4);
  });

  it("update payload: only price + supplied fields, never user_id/source/observed_on/buying_list_id", async () => {
    const f = fakeDb(seed());
    await handlePost(f.db, input());
    await handlePost(f.db, input({ comp_price: 1, notes: null }));
    const upd = f.log.find((l) => l.op === "update")!;
    expect(upd.payload).toEqual({ price: 1, notes: null });
  });

  it("insert row uses the TARGET's user_id and all fields", async () => {
    const f = fakeDb(seed());
    await handlePost(f.db, input({ max_buy_price: 0, source_url: "https://pc.com/x", notes: " n " }));
    const ins = f.log.find((l) => l.op === "insert")!;
    expect(ins.payload).toEqual({
      user_id: "u-1", buying_list_id: 7, source: "pricecharting", observed_on: "2026-12-20",
      price: 250, notes: "n", max_buy_price: 0, source_url: "https://pc.com/x",
    });
  });

  it("every update has an id filter and buying_list_id filter; .upsert is never called", async () => {
    const f = fakeDb(seed());
    const from = f.db.from;
    let upserts = 0;
    f.db.from = (t: string) => {
      const q = from(t);
      q.upsert = () => { upserts++; throw new Error("upsert called"); };
      return q;
    };
    for (let i = 0; i < 3; i++) await handlePost(f.db, input({ comp_price: 100 + i }));
    await handlePost(f.db, input({ source: "manual" }));
    expect(upserts).toBe(0);
    const updates = f.log.filter((l) => l.op === "update");
    expect(updates.length).toBe(2);
    for (const u of updates) {
      expect(u.filters!.map(([c2]) => c2)).toEqual(expect.arrayContaining(["id", "buying_list_id"]));
    }
  });

  it("23505 race where the competing row is still not visible -> 409 conflict", async () => {
    const f = fakeDb(seed(), { failInsertOnce: { code: "23505", message: "duplicate key" } });
    const e = await aerr(handlePost(f.db, input()));
    expect([e.status, e.code]).toEqual([409, "conflict"]);
  });

  it("other insert error -> 500 db_error with no DB detail leaked", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = fakeDb(seed(), { failInsertOnce: { code: "23514", message: "secret internal detail" } });
    const e = await aerr(handlePost(f.db, input()));
    expect([e.status, e.code]).toEqual([500, "db_error"]);
    expect(e.message).not.toContain("secret");
    spy.mockRestore();
  });

  it("pre-migration: max_buy_price -> 409 before any write; source_url -> 409", async () => {
    const f = fakeDb(seed(false), { migrated: false });
    for (const over of [{ max_buy_price: 238 }, { max_buy_price: 0 }, { source_url: "https://pc.com" }]) {
      const e = await aerr(handlePost(f.db, input(over)));
      expect([e.status, e.code]).toEqual([409, "migration_required"]);
    }
    expect(f.log.some((l) => l.op !== "select")).toBe(false);
    expect(f.tables.comps.length).toBe(1);
  });

  it("pre-migration without 036 fields: base insert + same-day update work", async () => {
    const f = fakeDb(seed(false), { migrated: false });
    const a = await handlePost(f.db, input({ notes: "x" }));
    expect(a.status).toBe(201);
    expect(a.body.comp).toMatchObject({ price: 250, notes: "x", max_buy_price: null, source_url: null });
    expect(f.tables.comps.at(-1)!.user_id).toBe("u-1");
    const b = await handlePost(f.db, input({ comp_price: 260, max_buy_price: null }));
    expect(b.body).toMatchObject({ action: "updated", comp: { id: a.body.comp.id, price: 260 } });
    for (const l of f.log.filter((x) => x.op !== "select")) {
      expect(Object.keys(l.payload!)).not.toContain("max_buy_price");
      expect(Object.keys(l.payload!)).not.toContain("source_url");
    }
  });

  it("resolves by notion_page_id after 036", async () => {
    const f = fakeDb(seed());
    const r = await handlePost(f.db, parseCompPost({ notion_page_id: "np-1", comp_price: 5 }, NOW));
    expect(r.body.target_id).toBe(7);
    expect(r.body.comp.observed_on).toBe("2026-12-25");
  });

  it("never reads buying_targets", async () => {
    const f = fakeDb(seed());
    await handlePost(f.db, input());
    expect(f.log.some((l) => l.table === "buying_targets")).toBe(false);
  });
});

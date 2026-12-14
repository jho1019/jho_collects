import { describe, expect, it } from "vitest";
import { toCentsOrNull } from "@/lib/dashboard/load";
import {
  NO_SEALED_FILTERS,
  buildSealedGroups,
  centsOrNull,
  compareSealedUnits,
  filterSealed,
  hasSealedFilters,
  isSealedHeld,
  normalizeSealedUnit,
  parseInventoryView,
  sealedHeldValue,
  sealedMoney,
  sealedSportOptions,
  sealedSubline,
  sealedUnitValueCents,
  type SealedViewUnit,
} from "../sealedView";

let nextId = 1;
const unit = (o: Partial<SealedViewUnit> = {}): SealedViewUnit => ({
  id: nextId++,
  lot_id: null,
  product_name: "2025 Prizm Basketball Hobby",
  year: "2025",
  manufacturer: "Panini",
  sport: "Basketball",
  product_type: "hobby",
  category: "business",
  intent: null,
  status: "held",
  acquisition_cost: null,
  acquired_on: null,
  est_value: null,
  est_value_source: null,
  est_valued_on: null,
  location: null,
  notes: null,
  list_price: null,
  list_channel: null,
  listed_on: null,
  sale_transaction_id: null,
  exited_on: null,
  opened_on: null,
  product_key: "2025 prizm basketball hobby",
  hide_stock_image: false,
  ...o,
});

describe("isSealedHeld (the one held predicate)", () => {
  it("held and listed are held; sold and opened are not", () => {
    expect(isSealedHeld({ status: "held" })).toBe(true);
    expect(isSealedHeld({ status: "listed" })).toBe(true);
    expect(isSealedHeld({ status: "sold" })).toBe(false);
    expect(isSealedHeld({ status: "opened" })).toBe(false);
  });
});

describe("value rule: est, else cost, else 0", () => {
  it("prefers est, falls back to cost, neither is 0", () => {
    expect(sealedUnitValueCents({ est_value: 5000, acquisition_cost: 3000 })).toBe(5000);
    expect(sealedUnitValueCents({ est_value: null, acquisition_cost: 3000 })).toBe(3000);
    expect(sealedUnitValueCents({ est_value: 0, acquisition_cost: 3000 })).toBe(0);
    expect(sealedUnitValueCents({ est_value: null, acquisition_cost: null })).toBe(0);
  });
  it("sealedHeldValue counts listed and pc, skips sold / opened, counts missing est", () => {
    const v = sealedHeldValue([
      { status: "held", est_value: 10000, acquisition_cost: 8000 },
      { status: "listed", est_value: null, acquisition_cost: 4000 },
      { status: "held", est_value: null, acquisition_cost: null },
      { status: "sold", est_value: 99900, acquisition_cost: 100 },
      { status: "opened", est_value: 5000, acquisition_cost: 5000 },
    ]);
    expect(v).toEqual({
      valueCents: 14000,
      units: 3,
      missingEst: 2,
      atCostCents: 4000,
      knownCostCents: 12000,
      withCost: 2,
      gapCents: 2000,
      gapUnits: 1,
    });
  });
});

describe("normalizeSealedUnit", () => {
  it("money strings to cents, null stays null, never 0", () => {
    const u = normalizeSealedUnit({
      id: "4",
      lot_id: "abc",
      product_name: "Blaster",
      product_type: "blaster",
      category: "pc",
      intent: null,
      status: "listed",
      acquisition_cost: "33.34",
      est_value: null,
      list_price: "49.99",
      sport: "",
    });
    expect(u).toMatchObject({
      id: 4,
      lot_id: "abc",
      category: "pc",
      status: "listed",
      acquisition_cost: 3334,
      est_value: null,
      list_price: 4999,
      sport: null,
    });
  });
  it("centsOrNull matches load.ts toCentsOrNull", () => {
    for (const v of [null, undefined, "", "0.00", "12.30", 19.99, "100"]) {
      expect(centsOrNull(v)).toBe(toCentsOrNull(v));
    }
  });
});

describe("parseInventoryView", () => {
  it("cards by default; sealed only on view=sealed; est=missing only with sealed", () => {
    expect(parseInventoryView({})).toEqual({ view: "cards", missingEst: false });
    expect(parseInventoryView({ view: "sealed" })).toEqual({ view: "sealed", missingEst: false });
    expect(parseInventoryView({ view: ["sealed"], est: "missing" })).toEqual({ view: "sealed", missingEst: true });
    expect(parseInventoryView({ est: "missing" })).toEqual({ view: "cards", missingEst: false });
    expect(parseInventoryView({ view: "SEALED" }).view).toBe("cards");
  });
});

describe("filterSealed", () => {
  const units = [
    unit({ intent: "hold", est_value: 100 }),
    unit({ intent: "sell", status: "listed" }),
    unit({ category: "pc", sport: "Football" }),
    unit({ status: "opened", sport: null }),
    unit({ status: "sold" }),
  ];
  it("no filters keeps everything", () => {
    expect(filterSealed(units, NO_SEALED_FILTERS)).toHaveLength(5);
    expect(hasSealedFilters(NO_SEALED_FILTERS)).toBe(false);
  });
  it("status / intent / category / sport", () => {
    expect(filterSealed(units, { ...NO_SEALED_FILTERS, status: "listed" }).map((u) => u.id)).toEqual([units[1].id]);
    expect(filterSealed(units, { ...NO_SEALED_FILTERS, intent: "unset" })).toHaveLength(3);
    expect(filterSealed(units, { ...NO_SEALED_FILTERS, category: "pc" })).toEqual([units[2]]);
    expect(filterSealed(units, { ...NO_SEALED_FILTERS, sport: "Football" })).toEqual([units[2]]);
    expect(filterSealed(units, { ...NO_SEALED_FILTERS, sport: "" })).toEqual([units[3]]);
  });
  it("est=missing: held / listed with no est only", () => {
    expect(filterSealed(units, NO_SEALED_FILTERS, true).map((u) => u.id)).toEqual([units[1].id, units[2].id]);
    expect(hasSealedFilters(NO_SEALED_FILTERS, true)).toBe(true);
  });
  it("opened / sold with no est are not 'missing est.': excluded from the filter and the count", () => {
    const opened = unit({ product_name: "2025 Prizm Basketball Hobby", status: "opened", est_value: null, acquisition_cost: 30000 });
    const sold = unit({ status: "sold", est_value: null });
    expect(filterSealed([opened, sold], NO_SEALED_FILTERS, true)).toEqual([]);
    expect(sealedMoney([opened, sold]).missingEst).toBe(0);
    expect(sealedHeldValue([opened, sold])).toMatchObject({ units: 0, missingEst: 0, atCostCents: 0 });
  });
  it("sport options sorted, no-sport last", () => {
    expect(sealedSportOptions(units)).toEqual(["Basketball", "Football", ""]);
  });
});

describe("sealedMoney (summary strip)", () => {
  it("held + listed only; EST only from units with est; GAP only units with both", () => {
    const m = sealedMoney([
      unit({ acquisition_cost: 10000, est_value: 15000 }), // +50
      unit({ status: "listed", acquisition_cost: 4000 }), // no est: cost only
      unit({ est_value: 2000 }), // est but no cost: EST yes, GAP no
      unit({ status: "opened", acquisition_cost: 8000, est_value: 9000 }), // excluded
      unit({ status: "sold", acquisition_cost: 6000, est_value: 7000 }), // excluded
    ]);
    expect(m).toEqual({
      units: 3,
      costCents: 14000,
      estCents: 17000,
      gap: { cents: 5000, units: 1, costCents: 10000 },
      missingEst: 1,
    });
  });
  it("no estimates: EST null, not $0; no gap", () => {
    const m = sealedMoney([unit({ acquisition_cost: 500 })]);
    expect(m.estCents).toBeNull();
    expect(m.gap).toBeNull();
  });
});

describe("buildSealedGroups", () => {
  it("a lot is a header group; a lot of one and a null lot are singles", () => {
    const lotA = [unit({ lot_id: "A", est_value: 100 }), unit({ lot_id: "A", est_value: 300 })];
    const lone = unit({ lot_id: "B", est_value: 50 });
    const none = unit({ est_value: 10 });
    const g = buildSealedGroups([...lotA, lone, none]);
    expect(g.map((x) => [x.kind, x.count])).toEqual([
      ["lot", 2],
      ["single", 1],
      ["single", 1],
    ]);
    expect(g[0].rows.map((r) => [r.est_value, r.index])).toEqual([
      [300, 1],
      [100, 2],
    ]);
    expect(g[2].key).toBe(`unit-${none.id}`);
  });

  it("sort: live first then est desc; opened / sold at the bottom, dimmed", () => {
    const rows = buildSealedGroups([
      unit({ lot_id: "L", status: "opened", est_value: 99999 }),
      unit({ lot_id: "L", est_value: null }),
      unit({ lot_id: "L", status: "listed", est_value: 500 }),
      unit({ lot_id: "L", status: "sold", est_value: 100 }),
    ])[0].rows;
    expect(rows.map((r) => [r.status, r.dim])).toEqual([
      ["listed", false],
      ["held", false],
      ["opened", true],
      ["sold", true],
    ]);
  });

  it("groups: live groups by best est desc; fully opened / sold groups last and dim", () => {
    const g = buildSealedGroups([
      unit({ status: "sold", est_value: 100000 }),
      unit({ est_value: 200 }),
      unit({ lot_id: "X", est_value: 900 }),
      unit({ lot_id: "X", status: "opened" }),
    ]);
    expect(g.map((x) => [x.rows[0].est_value, x.dim])).toEqual([
      [900, false],
      [200, false],
      [100000, true],
    ]);
  });

  it("every group starts collapsed: qty 1, 2, 3 and 4 units (Johnny, Dec 14 2026)", () => {
    const two = Array.from({ length: 2 }, () => unit({ lot_id: "W" }));
    const three = Array.from({ length: 3 }, () => unit({ lot_id: "T" }));
    const four = Array.from({ length: 4 }, () => unit({ lot_id: "F" }));
    const one = unit({ lot_id: "O" });
    const g = buildSealedGroups([...two, ...three, ...four, one, unit({})]);
    expect(Object.fromEntries(g.map((x) => [x.key, x.defaultOpen]))).toEqual({
      W: false,
      T: false,
      F: false,
      O: false,
      [g.find((x) => x.lot_id == null)!.key]: false,
    });
  });

  it("lot money is over held units only", () => {
    const g = buildSealedGroups([
      unit({ lot_id: "M", acquisition_cost: 1000, est_value: 1500 }),
      unit({ lot_id: "M", status: "sold", acquisition_cost: 1000, est_value: 3000 }),
    ])[0];
    expect(g.money).toMatchObject({ units: 1, costCents: 1000, estCents: 1500, gap: { cents: 500 } });
  });

  it("subline skips blanks", () => {
    expect(sealedSubline({ year: "2024", manufacturer: null, sport: "Baseball" })).toBe("2024 · Baseball");
  });

  it("compareSealedUnits: equal est falls back to id", () => {
    const a = unit({ est_value: 5 });
    const b = unit({ est_value: 5 });
    expect(compareSealedUnits(a, b)).toBeLessThan(0);
  });
});

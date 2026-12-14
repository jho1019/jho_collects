import { describe, expect, it } from "vitest";
import {
  FINAL_REASON,
  FORM_ERROR,
  PC_SELL_REASON,
  SEALED_TRANSITIONS,
  canTransition,
  centsToMoney,
  lotTotal,
  mapSealedWriteError,
  moneyToCents,
  validateSealedAdd,
  validateSealedLotSale,
  validateSealedLotPatch,
  validateSealedUnitPatch,
  type CurrentLotUnit,
  type CurrentSealedUnit,
} from "../sealedEdit";

const TODAY = "2026-12-05";
const base = {
  product_name: "  2025   Prizm Basketball  Hobby ",
  product_type: "hobby",
  qty: 2,
  cost_per_unit: "64.99",
  acquired_on: "2026-11-20",
};
const add = (o: Record<string, unknown> = {}) => validateSealedAdd({ ...base, ...o }, TODAY);
const errs = (r: { ok: boolean; errors?: unknown }) => (r.ok ? {} : (r as { errors: Record<string, string> }).errors);

describe("money in cents", () => {
  it("2 x 64.99 = 129.98 exactly", () => {
    expect(lotTotal(2, "64.99")).toBe("129.98");
    expect(lotTotal(3, "0.10")).toBe("0.30"); // 3 * 0.1 is 0.30000000000000004 in float
    expect(lotTotal(24, "33.33")).toBe("799.92");
    expect(moneyToCents("64.99")).toBe(6499);
    expect(moneyToCents("$5")).toBe(500);
    expect(centsToMoney(5)).toBe("0.05");
    expect(centsToMoney(20000)).toBe("200.00");
  });
});

describe("validateSealedAdd", () => {
  it("normalizes a minimal add with defaults", () => {
    const r = add();
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      product_name: "2025 Prizm Basketball Hobby",
      category: "business",
      status: "held",
      qty: 2,
      cost_per_unit: "64.99",
      intent: null,
      list_price: null,
      sold_price: null,
    });
  });

  it("requires a product name and caps it at 120", () => {
    expect(errs(add({ product_name: "  " })).product_name).toBe("Add a product name");
    expect(errs(add({ product_name: "x".repeat(121) })).product_name).toMatch(/120/);
    expect(add({ product_name: "x".repeat(120) }).ok).toBe(true);
  });

  it("qty is a whole number 1..24", () => {
    expect(errs(add({ qty: 0 })).qty).toBeTruthy();
    expect(errs(add({ qty: 25 })).qty).toBeTruthy();
    expect(errs(add({ qty: 1.5 })).qty).toBeTruthy();
    expect(add({ qty: 1 }).ok).toBe(true);
    expect(add({ qty: 24 }).ok).toBe(true);
    expect(add({ qty: "3" }).ok).toBe(true);
  });

  it("cost is required, $0 is allowed, negative and 3dp are not", () => {
    expect(errs(add({ cost_per_unit: "" })).cost_per_unit).toMatch(/0 is fine/);
    expect(add({ cost_per_unit: "0" }).ok).toBe(true);
    expect(errs(add({ cost_per_unit: "-1" })).cost_per_unit).toBeTruthy();
    expect(errs(add({ cost_per_unit: "1.234" })).cost_per_unit).toBeTruthy();
    expect(add({ qty: 1, cost_per_unit: "99999999.99" }).ok).toBe(true);
    expect(errs(add({ qty: 1, cost_per_unit: "100000000" })).cost_per_unit).toBeTruthy();
  });

  it("year is null or 4 digits; sport and type from their lists", () => {
    expect(add({ year: "2025" }).ok).toBe(true);
    expect(add({ year: "" }).ok).toBe(true);
    expect(errs(add({ year: "25" })).year).toBeTruthy();
    expect(add({ sport: "pokemon" }).ok).toBe(true);
    expect(errs(add({ sport: "hockey" })).sport).toBeTruthy();
    expect(errs(add({ product_type: "box" })).product_type).toBeTruthy();
    expect(errs(add({ product_type: "" })).product_type).toBeTruthy();
    expect(errs(add({ manufacturer: "m".repeat(61) })).manufacturer).toBeTruthy();
    expect(errs(add({ notes: "n".repeat(2001) })).notes).toBeTruthy();
  });

  it("acquired_on is required and can't be in the future (Pacific today)", () => {
    expect(errs(add({ acquired_on: "" })).acquired_on).toBeTruthy();
    expect(errs(add({ acquired_on: "2026-12-06" })).acquired_on).toMatch(/future/);
    expect(add({ acquired_on: TODAY }).ok).toBe(true);
  });

  it("rejects unknown keys", () => {
    expect(errs(add({ user_id: "x" }))[FORM_ERROR]).toMatch(/user_id/);
  });

  it("listed needs a list price > 0; listed_on defaults to today", () => {
    expect(errs(add({ status: "listed" })).list_price).toBeTruthy();
    expect(errs(add({ status: "listed", list_price: "0" })).list_price).toMatch(/more than/);
    const r = add({ status: "listed", list_price: "89.99", list_channel: "ebay" });
    expect(r.ok && r.value).toMatchObject({ list_price: "89.99", listed_on: TODAY, list_channel: "ebay" });
  });

  it("sold needs a price (>= 0, per unit) and a channel (no default); date defaults today", () => {
    expect(errs(add({ status: "sold" })).sold_price).toBeTruthy();
    expect(errs(add({ status: "sold", sold_price: "0" })).sold_platform).toBe("Pick where it sold");
    expect(errs(add({ status: "sold", sold_price: "0", sold_platform: "  " })).sold_platform).toBe("Pick where it sold");
    const r = add({ status: "sold", sold_price: "0", sold_platform: "card_show" });
    expect(r.ok && r.value).toMatchObject({ sold_price: "0.00", sold_on: TODAY, sold_platform: "card_show" });
    expect(errs(add({ status: "sold", sold_price: "10", sold_platform: "na" })).sold_platform).toBe("Pick where it sold");
  });

  it("sold before purchase or in the future is rejected", () => {
    expect(errs(add({ status: "sold", sold_price: "10", sold_on: "2026-11-19" })).sold_on).toMatch(/before/);
    expect(errs(add({ status: "sold", sold_price: "10", sold_on: "2026-12-06" })).sold_on).toMatch(/future/);
    expect(add({ status: "sold", sold_price: "10", sold_on: "2026-11-20", sold_platform: "ebay" }).ok).toBe(true);
  });

  it("opened defaults opened_on to today", () => {
    const r = add({ status: "opened" });
    expect(r.ok && r.value.opened_on).toBe(TODAY);
  });

  it("fields foreign to the status are dropped, not rejected", () => {
    const r = add({ status: "held", list_price: "garbage", sold_price: "-5", sold_on: "nope", opened_on: "x" });
    expect(r.ok).toBe(true);
    expect(r.ok && r.value).toMatchObject({ list_price: null, sold_price: null, sold_on: null, opened_on: null });
  });

  it("pc can't be listed or sold, and has no intent", () => {
    expect(errs(add({ category: "pc", status: "listed", list_price: "5" })).status).toBe(PC_SELL_REASON);
    expect(errs(add({ category: "pc", status: "sold", sold_price: "5" })).status).toBe(PC_SELL_REASON);
    expect(errs(add({ category: "pc", intent: "hold" })).intent).toBeTruthy();
    expect(add({ category: "pc", status: "opened" }).ok).toBe(true);
    expect(add({ category: "business", intent: "sell" }).ok).toBe(true);
  });
});

describe("validateSealedUnitPatch", () => {
  const cur = (o: Partial<CurrentSealedUnit> = {}): CurrentSealedUnit => ({
    status: "held",
    category: "business",
    intent: null,
    acquired_on: "2026-11-20",
    est_value: null,
    location: null,
    notes: null,
    list_price: null,
    listed_on: null,
    list_channel: null,
    ...o,
  });
  const v = (patch: Record<string, unknown>, c: Partial<CurrentSealedUnit> = {}) =>
    validateSealedUnitPatch(patch, TODAY, cur(c));

  it("transition table", () => {
    expect(SEALED_TRANSITIONS).toEqual({
      held: ["listed", "opened", "sold"],
      listed: ["held", "opened", "sold"],
      sold: [],
      opened: [],
    });
    expect(canTransition("held", "held")).toBe(true);
    expect(canTransition("sold", "held")).toBe(false);
    expect(canTransition("opened", "sold")).toBe(false);
  });

  it("est_value edit stamps manual + today; clearing nulls both; unchanged writes nothing", () => {
    const r = v({ est_value: "120" });
    expect(r.ok && r.update).toEqual({ est_value: "120.00", est_value_source: "manual", est_valued_on: TODAY });
    const c = v({ est_value: "" }, { est_value: "99.00" });
    expect(c.ok && c.update).toEqual({ est_value: null, est_value_source: null, est_valued_on: null });
    const same = v({ est_value: "99" }, { est_value: "99.00" });
    expect(same.ok && same.update).toEqual({});
  });

  it("writes only changed fields", () => {
    const r = v({ location: " Shelf  A ", notes: "same", intent: "" }, { location: "Shelf B", notes: "same" });
    expect(r.ok && r.update).toEqual({ location: "Shelf A" });
  });

  it("intent is forced null for pc", () => {
    const r = v({ intent: "sell" }, { category: "pc", intent: null });
    expect(r.ok && r.update).toEqual({});
  });

  it("held -> listed needs a price > 0 and defaults listed_on", () => {
    expect(errs(v({ status: "listed" })).list_price).toBeTruthy();
    expect(errs(v({ status: "listed", list_price: "0" })).list_price).toBeTruthy();
    const r = v({ status: "listed", list_price: "80", list_channel: "ebay" });
    expect(r.ok && r.update).toEqual({ status: "listed", list_price: "80.00", listed_on: TODAY, list_channel: "ebay" });
    expect(r.ok && r.action).toBeNull();
  });

  it("listed -> held clears the listing", () => {
    const r = v({ status: "held" }, { status: "listed", list_price: "80.00", listed_on: "2026-12-01", list_channel: "ebay" });
    expect(r.ok && r.update).toEqual({ status: "held", list_price: null, listed_on: null, list_channel: null });
  });

  it("held -> opened defaults opened_on and goes through the open RPC", () => {
    const r = v({ status: "opened" });
    expect(r.ok && r.action).toEqual({ kind: "open", on: TODAY });
    expect(r.ok && r.update).toEqual({});
  });

  it("listed -> sold goes through the sell RPC; channel required, date defaults", () => {
    expect(errs(v({ status: "sold", sold_price: "25" }, { status: "listed", list_price: "30.00" })).sold_platform).toBe("Pick where it sold");
    const r = v({ status: "sold", sold_price: "25", sold_platform: "ebay" }, { status: "listed", list_price: "30.00" });
    expect(r.ok && r.action).toEqual({ kind: "sell", price: "25.00", on: TODAY, platform: "ebay" });
    expect(errs(v({ status: "sold" })).sold_price).toBeTruthy();
    expect(errs(v({ status: "sold", sold_price: "5", sold_on: "2026-11-01" })).sold_on).toMatch(/before/);
  });

  it("sold and opened are final, but est / location / notes / intent stay editable", () => {
    expect(errs(v({ status: "held" }, { status: "sold" })).status).toBe(FINAL_REASON.sold);
    expect(errs(v({ status: "listed", list_price: "5" }, { status: "opened" })).status).toBe(FINAL_REASON.opened);
    const r = v({ est_value: "10", location: "Box", notes: "n", intent: "hold" }, { status: "sold" });
    expect(r.ok && Object.keys(r.update).sort()).toEqual(
      ["est_value", "est_value_source", "est_valued_on", "intent", "location", "notes"],
    );
    expect(v({ status: "sold" }, { status: "sold" }).ok).toBe(true);
  });

  it("pc can't be listed or sold", () => {
    expect(errs(v({ status: "listed", list_price: "5" }, { category: "pc" })).status).toBe(PC_SELL_REASON);
    expect(errs(v({ status: "sold", sold_price: "5" }, { category: "pc" })).status).toBe(PC_SELL_REASON);
    expect(v({ status: "opened" }, { category: "pc" }).ok).toBe(true);
  });

  it("sale fields without a sale are dropped", () => {
    const r = v({ sold_price: "junk", opened_on: "junk", list_price: "junk" });
    expect(r.ok && r.update).toEqual({});
  });

  it("rejects unknown keys", () => {
    expect(errs(v({ acquisition_cost: "1" }))[FORM_ERROR]).toBeTruthy();
  });
});

describe("validateSealedLotPatch", () => {
  const u = (o: Partial<CurrentLotUnit> = {}): CurrentLotUnit => ({
    id: 1,
    status: "held",
    category: "business",
    intent: "sell",
    product_name: "Prizm Hobby",
    year: "2025",
    manufacturer: "Panini",
    sport: "basketball",
    product_type: "hobby",
    acquisition_cost: "64.99",
    acquired_on: "2026-11-20",
    location: null,
    exited_on: null,
    opened_on: null,
    ...o,
  });

  it("writes only columns some unit doesn't hold; cost maps to acquisition_cost", () => {
    const r = validateSealedLotPatch(
      { product_name: "Prizm Hobby", cost_per_unit: "60", year: "2025", location: "Closet" },
      TODAY,
      [u(), u({ id: 2, status: "sold", exited_on: "2026-12-01" })],
    );
    expect(r.ok && r.update).toEqual({ acquisition_cost: "60.00", location: "Closet" });
  });

  it("add_units grows only, up to 24 units in the lot", () => {
    const units = [u(), u({ id: 2 })];
    const r = validateSealedLotPatch({ add_units: 3 }, TODAY, units);
    expect(r.ok && r.addUnits).toBe(3);
    expect(errs(validateSealedLotPatch({ add_units: -1 }, TODAY, units)).add_units).toBeTruthy();
    expect(errs(validateSealedLotPatch({ add_units: 23 }, TODAY, units)).add_units).toBeTruthy();
    expect(validateSealedLotPatch({ add_units: 22 }, TODAY, units).ok).toBe(true);
  });

  it("moving to pc clears intent and is refused with listed / sold units", () => {
    const r = validateSealedLotPatch({ category: "pc" }, TODAY, [u(), u({ id: 2, status: "opened", opened_on: TODAY })]);
    expect(r.ok && r.update).toEqual({ category: "pc", intent: null });
    expect(errs(validateSealedLotPatch({ category: "pc" }, TODAY, [u({ status: "listed" })])).category).toBeTruthy();
  });

  it("acquired_on can't be after a unit's sale / opening, nor in the future", () => {
    const units = [u({ status: "sold", exited_on: "2026-11-25" })];
    expect(errs(validateSealedLotPatch({ acquired_on: "2026-11-26" }, TODAY, units)).acquired_on).toBeTruthy();
    expect(errs(validateSealedLotPatch({ acquired_on: "2026-12-06" }, TODAY, [u()])).acquired_on).toMatch(/future/);
    expect(validateSealedLotPatch({ acquired_on: "2026-11-25" }, TODAY, units).ok).toBe(true);
  });

  it("hide_stock_image: boolean only; written only when some unit differs", () => {
    const units = [u(), u({ id: 2, hide_stock_image: true })];
    const r = validateSealedLotPatch({ hide_stock_image: true }, TODAY, units);
    expect(r.ok && r.update).toEqual({ hide_stock_image: true });
    const same = validateSealedLotPatch({ hide_stock_image: true }, TODAY, [u({ hide_stock_image: true })]);
    expect(same.ok && same.update).toEqual({});
    // A row read before 034 (no column) counts as false.
    const legacy = validateSealedLotPatch({ hide_stock_image: false }, TODAY, [u()]);
    expect(legacy.ok && legacy.update).toEqual({});
    expect(errs(validateSealedLotPatch({ hide_stock_image: "yes" }, TODAY, units)).hide_stock_image).toBeTruthy();
    expect(errs(validateSealedLotPatch({ hide_stock_image: 1 }, TODAY, units)).hide_stock_image).toBeTruthy();
  });

  it("a $0 cost and an empty lot", () => {
    const r = validateSealedLotPatch({ cost_per_unit: "0" }, TODAY, [u()]);
    expect(r.ok && r.update).toEqual({ acquisition_cost: "0.00" });
    expect(errs(validateSealedLotPatch({ product_name: "x" }, TODAY, []))[FORM_ERROR]).toBeTruthy();
  });
});

describe("mapSealedWriteError", () => {
  it("maps the pc guard, unique and others", () => {
    const pc = { code: "23514", message: "sealed product 4 is personal collection (category pc) and cannot be sold" };
    expect(mapSealedWriteError(pc)).toEqual({ field: "status", message: PC_SELL_REASON });
    expect(mapSealedWriteError(pc, ["category"]).field).toBe("category");
    expect(mapSealedWriteError({ code: "23505", message: "dup" }).field).toBe(FORM_ERROR);
    expect(mapSealedWriteError({ code: "XX000", message: "secret internals" })).toEqual({
      message: "Couldn't save the sealed product.",
    });
    expect(mapSealedWriteError({ code: "P0001", message: "lot x has 1 unit(s) on hand, cannot sell 2" }).message).toMatch(/on hand/);
  });
});

describe("validateSealedLotSale: Sold on is required", () => {
  const held = [{ status: "held", category: "business", acquired_on: "2026-11-20" }] as const;
  it("blank channel is an error, not a default", () => {
    const r = validateSealedLotSale({ sold_price: "10" }, TODAY, held);
    expect(!r.ok && r.errors.sold_platform).toBe("Pick where it sold");
    const ok = validateSealedLotSale({ sold_price: "10", sold_platform: "local" }, TODAY, held);
    expect(ok.ok && ok.value.sold_platform).toBe("local");
  });
});

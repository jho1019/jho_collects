import { describe, expect, it } from "vitest";
import { shortDate, validateSealedUnitPatch } from "@/lib/sealedEdit";
import {
  addPayload,
  addedToast,
  applySuggestion,
  blankForm,
  checkForm,
  clearNotice,
  currentUnit,
  deleteConfirm,
  deletedToast,
  errorCount,
  errorSummary,
  estInfo,
  finalStatusText,
  firstBadField,
  formFromStored,
  isDirty,
  lotPaidText,
  sourceLabel,
  lotPayload,
  matchSuggestion,
  productSuggestions,
  qtyHelper,
  sameMoneyText,
  stepQty,
  toFormErrors,
  totalReadout,
  unitPayload,
  type SealedFormValues,
} from "@/lib/sealedForm";
import type { SealedViewUnit } from "@/lib/sealedView";

const TODAY = "2026-12-05";

function unit(over: Partial<SealedViewUnit> = {}): SealedViewUnit {
  return {
    id: 1,
    lot_id: "11111111-1111-4111-8111-111111111111",
    product_name: "2025 Prizm Basketball Hobby",
    year: "2025",
    manufacturer: "Panini",
    sport: "basketball",
    product_type: "hobby",
    category: "business",
    intent: null,
    status: "held",
    acquisition_cost: 41000,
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
    product_key: "2025 prizm basketball hobby",
    hide_stock_image: false,
    ...over,
  };
}

const filled = (over: Partial<SealedFormValues> = {}): SealedFormValues => ({
  ...blankForm(TODAY),
  product_name: "2025 Prizm Basketball Hobby",
  product_type: "hobby",
  cost_per_unit: "64.99",
  ...over,
});

describe("ADD payload", () => {
  it("defaults: Business, qty 1, today, Held, intent unset", () => {
    expect(blankForm(TODAY)).toMatchObject({ category: "business", qty: "1", acquired_on: TODAY, status: "held", intent: "", sold_platform: "" });
  });

  it("Sold on has no default: blank until picked, then sent as picked", () => {
    const u = unit();
    expect(formFromStored([u], u, TODAY).sold_platform).toBe("");
    const errs = checkForm("add", filled({ status: "sold", sold_price: "70" }), blankForm(TODAY), TODAY, { units: [], unit: null });
    expect(errs.sold_platform).toBe("Pick where it sold");
    const b = formFromStored([u], u, TODAY);
    expect(checkForm("unit", { ...b, status: "sold", sold_price: "70" }, b, TODAY, { units: [u], unit: u }).sold_platform).toBe("Pick where it sold");
    expect(checkForm("add", filled({ status: "sold", sold_price: "70", sold_platform: "lcs" }), blankForm(TODAY), TODAY, { units: [], unit: null })).toEqual({});
  });

  it("leaves out the fields of other statuses", () => {
    const p = addPayload(filled({ status: "held", list_price: "99", sold_price: "10" }));
    expect(p).not.toHaveProperty("list_price");
    expect(p).not.toHaveProperty("sold_price");
    expect(addPayload(filled({ status: "listed", list_price: "99" }))).toMatchObject({ list_price: "99", listed_on: TODAY });
    expect(addPayload(filled({ status: "sold", sold_price: "70" }))).toMatchObject({ sold_price: "70", sold_on: TODAY, sold_platform: "" });
    expect(addPayload(filled({ status: "sold", sold_price: "70", sold_platform: "ebay" }))).toMatchObject({ sold_platform: "ebay" });
  });

  it("PC never sends an intent", () => {
    expect(addPayload(filled({ category: "pc", intent: "hold" })).intent).toBe("");
  });

  it("valid qty 2 add passes the shared validator", () => {
    expect(checkForm("add", filled({ qty: "2" }), blankForm(TODAY), TODAY, { units: [], unit: null })).toEqual({});
  });
});

describe("dirty detection", () => {
  const u = unit({ est_value: 45000, est_value_source: "cdp", est_valued_on: "2026-12-01" });
  const base = formFromStored([u], u, TODAY);

  it("an untouched edit is clean; 45 vs 45.00 is not a change", () => {
    expect(isDirty("unit", base, base)).toBe(false);
    expect(isDirty("combined", base, base)).toBe(false);
    expect(isDirty("unit", { ...base, est_value: "450" }, base)).toBe(false);
    expect(sameMoneyText("45", "45.00")).toBe(true);
  });

  it("whitespace-only text changes are not dirty", () => {
    expect(isDirty("unit", { ...base, location: "  Shelf   A " }, base)).toBe(false);
  });

  it("add is dirty once anything differs from the blank form", () => {
    const b = blankForm(TODAY);
    expect(isDirty("add", b, b)).toBe(false);
    expect(isDirty("add", { ...b, product_name: "x" }, b)).toBe(true);
  });

  it("unit edit sends only what changed", () => {
    expect(unitPayload({ ...base, notes: "corner dent" }, base)).toEqual({ notes: "corner dent" });
    expect(unitPayload({ ...base, status: "listed", list_price: "500" }, base)).toEqual({ status: "listed", list_price: "500", listed_on: TODAY });
  });

  it("sold / opened units never send a status", () => {
    const s = unit({ status: "sold", exited_on: "2026-12-01" });
    const b = formFromStored([s], s, TODAY);
    expect(unitPayload({ ...b, status: "held", intent: "hold" }, b)).toEqual({ intent: "hold" });
  });

  it("listed unit edits its ask without a status", () => {
    const l = unit({ status: "listed", list_price: 50000, listed_on: "2026-11-25" });
    const b = formFromStored([l], l, TODAY);
    expect(unitPayload({ ...b, list_price: "480" }, b)).toEqual({ list_price: "480" });
  });

  it("lot edit: changed fields + add_units; qty can only grow", () => {
    const units = [unit({ id: 1 }), unit({ id: 2 }), unit({ id: 3 })];
    const b = formFromStored(units, null, TODAY);
    expect(b.qty).toBe("3");
    expect(lotPayload(b, b)).toEqual({});
    expect(lotPayload({ ...b, qty: "4", cost_per_unit: "400" }, b)).toEqual({ add_units: 1, cost_per_unit: "400" });
    expect(lotPayload({ ...b, cost_per_unit: "410" }, b)).toEqual({});
    // Lower than stored: sent as is so the validator rejects it.
    const errs = checkForm("lot", { ...b, qty: "2" }, b, TODAY, { units, unit: null });
    expect(errs.qty).toMatch(/Add 0 to 21 more/);
  });

  it("combined: location goes with the unit, not the lot", () => {
    expect(lotPayload({ ...base, location: "Bin 2" }, base, false)).toEqual({});
    expect(unitPayload({ ...base, location: "Bin 2" }, base)).toEqual({ location: "Bin 2" });
  });

  it("lot location shows blank when units disagree", () => {
    const b = formFromStored([unit({ id: 1 }), unit({ id: 2, location: "Bin" })], null, TODAY);
    expect(b.location).toBe("");
    expect(formFromStored([unit({ id: 1 }), unit({ id: 2 })], null, TODAY).location).toBe("Shelf A");
  });
});

describe("est value: source labels / manual stamping", () => {
  const u = unit({ est_value: 45000, est_value_source: "cdp", est_valued_on: "2026-12-01" });

  it("stored CDP value: helper text, no M, no link while untouched", () => {
    expect(estInfo("450.00", u)).toEqual({
      manual: false,
      manualText: null,
      source: { label: "Card Dealer Pro", text: "Card Dealer Pro $450.00 · Dec 1", restore: "450.00", link: "Reset to Card Dealer Pro" },
      canRestore: false,
    });
  });

  it("typing a different value makes it manual and offers Reset to Card Dealer Pro", () => {
    const e = estInfo("500", u);
    expect(e.manual).toBe(true);
    expect(e.manualText).toBe("Manual · today");
    expect(e.canRestore).toBe(true);
    expect(e.source?.link).toBe("Reset to Card Dealer Pro");
    // Restoring puts back the stored string: no est change is sent, so the server keeps 'cdp'.
    const base = formFromStored([u], u, TODAY);
    expect(unitPayload({ ...base, est_value: e.source!.restore }, base)).toEqual({});
  });

  it("the server stamps manual / today for a typed value", () => {
    const r = validateSealedUnitPatch({ est_value: "500" }, TODAY, currentUnit(u));
    expect(r.ok && r.update).toEqual({ est_value: "500.00", est_value_source: "manual", est_valued_on: TODAY });
  });

  it("sources are labelled, never raw tokens", () => {
    expect(sourceLabel("cdp")).toBe("Card Dealer Pro");
    expect(sourceLabel("ebay_sold")).toBe("eBay sold");
    expect(sourceLabel("manual")).toBe("Manual");
    expect(sourceLabel("card_ladder")).toBe("Card ladder");
    expect(sourceLabel("psa__price_guide")).toBe("Psa price guide");
    const e = estInfo("520.00", unit({ est_value: 52000, est_value_source: "ebay_sold", est_valued_on: "2026-12-02" }));
    expect(e.source).toMatchObject({ text: "eBay sold $520.00 · Dec 2", link: "Reset to eBay sold" });
    expect(e.canRestore).toBe(false);
    const typed = estInfo("480", unit({ est_value: 52000, est_value_source: "ebay_sold", est_valued_on: "2026-12-02" }));
    expect(typed).toMatchObject({ manual: true, manualText: "Manual · today", canRestore: true });
    expect(typed.source?.link).toBe("Reset to eBay sold");
    expect(estInfo("", unit({ est_value: 1200, est_value_source: "card_ladder", est_valued_on: null })).source?.text).toBe("Card ladder $12.00");
  });

  it("stored manual source: no reset link, even when the typed value differs", () => {
    const m = unit({ est_value: 1200, est_value_source: "manual", est_valued_on: "2026-11-02" });
    expect(estInfo("15", m)).toMatchObject({ manual: true, manualText: "Manual · today", source: null, canRestore: false });
    expect(estInfo("", m)).toMatchObject({ source: null, canRestore: false });
  });

  it("a stored manual value keeps its date", () => {
    expect(estInfo("12.00", unit({ est_value: 1200, est_value_source: "manual", est_valued_on: "2026-11-02" }))).toMatchObject({ manual: true, manualText: "Manual · Nov 2", source: null });
  });

  it("add: typing makes it manual", () => {
    expect(estInfo("", null).manual).toBe(false);
    expect(estInfo("30", null)).toMatchObject({ manual: true, manualText: "Manual · today", source: null });
  });
});

describe("errors: copy, ordering, first bad field", () => {
  it("spec copy for the named messages", () => {
    const errs = checkForm("add", { ...blankForm(TODAY), status: "listed" }, blankForm(TODAY), TODAY, { units: [], unit: null });
    expect(errs.product_type).toBe("Pick a product type");
    expect(errs.list_price).toBe("Add a list price");
    expect(errs.product_name).toBe("Add a product name");
  });

  it("sold date before purchase uses the Nov 20 style", () => {
    expect(shortDate("2026-11-20")).toBe("Nov 20");
    const errs = checkForm("add", filled({ acquired_on: "2026-11-20", status: "sold", sold_price: "70", sold_on: "2026-11-19" }), blankForm(TODAY), TODAY, { units: [], unit: null });
    expect(errs.sold_on).toBe("Sold date can't be before purchase date (Nov 20)");
    const u = unit();
    const b = formFromStored([u], u, TODAY);
    expect(checkForm("unit", { ...b, status: "sold", sold_price: "5", sold_on: "2026-11-01" }, b, TODAY, { units: [u], unit: u }).sold_on).toBe(
      "Sold date can't be before purchase date (Nov 20)",
    );
  });

  it("combined: the edited purchase date is the one checked", () => {
    const u = unit();
    const b = formFromStored([u], u, TODAY);
    const errs = checkForm("combined", { ...b, acquired_on: "2026-12-02", status: "sold", sold_price: "5", sold_on: "2026-12-01" }, b, TODAY, { units: [u], unit: u });
    expect(errs.sold_on).toBe("Sold date can't be before purchase date (Dec 2)");
  });

  it("first bad field follows the form, top to bottom; count ignores the form error", () => {
    const errs = { notes: "x", sold_price: "y", product_type: "z", form: "w" };
    expect(firstBadField(errs)).toBe("product_type");
    expect(errorCount(errs)).toBe(3);
    expect(errorSummary(3)).toBe("3 fields need a fix");
    expect(errorSummary(1)).toBe("1 field needs a fix");
    expect(firstBadField({})).toBeNull();
  });

  it("server keys map onto form fields (add_units → qty)", () => {
    expect(toFormErrors({ add_units: "too many", form: "dup" })).toEqual({ qty: "too many", form: "dup" });
  });
});

describe("read-outs", () => {
  it("unit-edit lot summary: per-unit paid first, then the lot total", () => {
    expect(lotPaidText(41000, 123000, true)).toEqual({ paid: "$410.00 paid", lot: "lot $1,230.00" });
    // A real $0 cost is shown; a missing unit cost is not invented as $0.00.
    expect(lotPaidText(0, 0, true)).toEqual({ paid: "$0.00 paid", lot: "lot $0.00" });
    expect(lotPaidText(null, 82000, true)).toEqual({ paid: null, lot: "lot $820.00" });
    expect(lotPaidText(null, 0, false)).toEqual({ paid: null, lot: "cost unknown" });
  });

  it("estimate source text has a thousands separator; restore value stays plain", () => {
    const info = estInfo("", { est_value: 123456, est_value_source: "cdp", est_valued_on: "2026-12-01" });
    expect(info.source?.text).toBe("Card Dealer Pro $1,234.56 · Dec 1");
    expect(info.source?.restore).toBe("1234.56");
  });

  it("live total in exact cents", () => {
    expect(totalReadout("2", "64.99")).toBe("Total $129.98");
    expect(totalReadout("3", "0")).toBe("Total $0.00");
    expect(totalReadout("10", "129.98")).toBe("Total $1,299.80");
    expect(totalReadout("2", "abc")).toBeNull();
    expect(totalReadout("25", "1")).toBeNull();
  });

  it("qty stepper stays within 1-24 (lot: from the stored size)", () => {
    expect(stepQty("1", -1, 1)).toBe("1");
    expect(stepQty("24", 1, 1)).toBe("24");
    expect(stepQty("3", -1, 3)).toBe("3");
    expect(stepQty("", 1, 1)).toBe("2");
    expect(qtyHelper("add", "2", 1)).toBe("Creates 2 units in one lot");
    expect(qtyHelper("lot", "3", 3)).toBe("+1 adds a unit");
    expect(qtyHelper("lot", "4", 3)).toMatch(/^Adds 1 unit/);
  });

  it("clear notice when leaving listed / dropping a typed price", () => {
    const l = unit({ status: "listed", list_price: 50000, listed_on: "2026-11-25" });
    const b = formFromStored([l], l, TODAY);
    expect(clearNotice("unit", { ...b, status: "held" }, b)).toBe("List price will be cleared");
    expect(clearNotice("unit", b, b)).toBeNull();
    expect(clearNotice("add", filled({ status: "held", list_price: "9" }), blankForm(TODAY))).toBe("List price will be cleared");
    expect(clearNotice("add", filled({ status: "held", sold_price: "9" }), blankForm(TODAY))).toBe("Sold price will be cleared");
  });

  it("suggestions: distinct names, newest details; picking pre-fills", () => {
    const list = productSuggestions([
      unit({ id: 1, manufacturer: "Old" }),
      unit({ id: 5, manufacturer: "Panini", product_name: "2025 prizm basketball hobby" }),
      unit({ id: 2, product_name: "Cosmic Eclipse ETB", sport: "pokemon", product_type: "other", year: null, manufacturer: null }),
    ]);
    expect(list.map((s) => s.product_name)).toEqual(["2025 prizm basketball hobby", "Cosmic Eclipse ETB"]);
    const s = matchSuggestion(list, "cosmic  eclipse etb")!;
    expect(applySuggestion(filled({ year: "2024" }), s)).toMatchObject({ product_name: "Cosmic Eclipse ETB", year: "", sport: "pokemon", product_type: "other" });
    expect(matchSuggestion(list, "nope")).toBeNull();
  });

  it("delete copy: sold sales stay in the ledger", () => {
    expect(deleteConfirm([unit()], false)).toBe("Delete this unit? This can't be undone.");
    expect(deleteConfirm([unit({ status: "sold" })], false)).toBe(
      "Delete this unit? This can't be undone. Its sale stays in your ledger but will show without a cost.",
    );
    expect(deleteConfirm([unit(), unit({ status: "sold" }), unit({ status: "sold" })], true)).toBe(
      "Delete this lot (3 units)? This can't be undone. Their sales stay in your ledger but will show without a cost.",
    );
    expect(deletedToast(1)).toBe("Deleted 1 unit");
    expect(addedToast(2)).toBe("Added 2 units");
  });

  it("final status read-out", () => {
    expect(finalStatusText(unit({ status: "sold", exited_on: "2026-11-30" }))).toBe("Sold · Nov 30");
    expect(finalStatusText(unit({ status: "opened", opened_on: null }))).toBe("Opened");
  });
});

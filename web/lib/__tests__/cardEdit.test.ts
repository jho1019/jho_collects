import { describe, expect, it } from "vitest";
import {
  EDITABLE_FIELDS,
  PC_STATUS_REASON,
  buildPatch,
  cleanLocationName,
  findSpot,
  formFromCard,
  isMissingTable,
  locationOptions,
  mapCardWriteError,
  needsCost,
  needsPrice,
  pacificToday,
  validateCardPatch,
  type EditableCard,
} from "@/lib/cardEdit";

const TODAY = "2026-11-28";
const v = (raw: unknown, current = {}) => validateCardPatch(raw, TODAY, current);
const upd = (raw: unknown, current = {}) => {
  const r = v(raw, current);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.update;
};
const errs = (raw: unknown, current = {}) => {
  const r = v(raw, current);
  if (r.ok) throw new Error(`expected errors, got ${JSON.stringify(r.update)}`);
  return r.errors;
};

describe("validateCardPatch: money", () => {
  it("normalizes to a 2-decimal string; blank is null", () => {
    expect(upd({ acquisition_cost: "12" })).toEqual({ acquisition_cost: "12.00" });
    expect(upd({ acquisition_cost: "12.5" })).toEqual({ acquisition_cost: "12.50" });
    expect(upd({ acquisition_cost: "$7.25" })).toEqual({ acquisition_cost: "7.25" });
    expect(upd({ acquisition_cost: 3.1 })).toEqual({ acquisition_cost: "3.10" });
    expect(upd({ acquisition_cost: "0" })).toEqual({ acquisition_cost: "0.00" });
    expect(upd({ acquisition_cost: "  " })).toEqual({ acquisition_cost: null });
    expect(upd({ acquisition_cost: null })).toEqual({ acquisition_cost: null });
  });
  it("boundaries: negative, 1e8, 3 decimals, comma", () => {
    expect(errs({ acquisition_cost: "-1" }).acquisition_cost).toMatch(/negative/);
    expect(errs({ acquisition_cost: -1 }).acquisition_cost).toMatch(/negative/);
    expect(errs({ acquisition_cost: "100000000" }).acquisition_cost).toMatch(/100,000,000/);
    expect(errs({ acquisition_cost: 1e8 }).acquisition_cost).toBeTruthy();
    expect(upd({ acquisition_cost: "99999999.99" })).toEqual({ acquisition_cost: "99999999.99" });
    expect(errs({ acquisition_cost: "1.234" }).acquisition_cost).toMatch(/2 decimal/);
    expect(errs({ acquisition_cost: "1,234" }).acquisition_cost).toBeTruthy();
    expect(errs({ est_value: "abc" }).est_value).toBeTruthy();
    expect(errs({ est_value: "1e3" }).est_value).toBeTruthy();
  });
  it("est_value stamps source manual + today; clearing nulls all three", () => {
    expect(upd({ est_value: "45" })).toEqual({
      est_value: "45.00",
      est_value_source: "manual",
      est_valued_on: TODAY,
    });
    expect(upd({ est_value: "" })).toEqual({
      est_value: null,
      est_value_source: null,
      est_valued_on: null,
    });
    expect(upd({ acquisition_cost: "1" })).not.toHaveProperty("est_value_source");
  });
});

describe("validateCardPatch: acquired_on", () => {
  it("accepts real dates in range, today + 1 tolerance; blank is null", () => {
    expect(upd({ acquired_on: "2026-09-03" })).toEqual({ acquired_on: "2026-09-03" });
    expect(upd({ acquired_on: "1990-01-01" })).toEqual({ acquired_on: "1990-01-01" });
    expect(upd({ acquired_on: "2026-11-29" })).toEqual({ acquired_on: "2026-11-29" });
    expect(upd({ acquired_on: "" })).toEqual({ acquired_on: null });
  });
  it("rejects future, 1989, impossible and malformed dates", () => {
    expect(errs({ acquired_on: "2026-11-30" }).acquired_on).toMatch(/future/);
    expect(errs({ acquired_on: "1989-12-31" }).acquired_on).toMatch(/1990/);
    expect(errs({ acquired_on: "2026-02-30" }).acquired_on).toMatch(/exist/);
    expect(errs({ acquired_on: "9/3/2026" }).acquired_on).toBeTruthy();
  });
});

describe("validateCardPatch: grading", () => {
  const psa = { grader: "PSA" };
  it("grade 1-10 with halves", () => {
    expect(upd({ grade: "9.5" }, psa)).toEqual({ grade: "9.5" });
    expect(upd({ grade: "10" }, psa)).toEqual({ grade: "10" });
    expect(upd({ grade: "2.5" }, psa)).toEqual({ grade: "2.5" });
    expect(upd({ grade: "1" }, psa)).toEqual({ grade: "1" });
    for (const bad of ["10.5", "0", "A", "9.7", "11"]) {
      expect(errs({ grade: bad }, psa).grade, bad).toBeTruthy();
    }
  });
  it("grader is trimmed, uppercased, letters/digits <= 12", () => {
    expect(upd({ grader: " psa " })).toEqual({ grader: "PSA" });
    expect(errs({ grader: "P S A" }).grader).toBeTruthy();
    expect(errs({ grader: "ABCDEFGHIJKLM" }).grader).toBeTruthy();
    expect(upd({ grader: "" })).toEqual({ grader: null });
  });
  it("a grade or cert needs a grader (error on grader)", () => {
    expect(errs({ grade: "9" }).grader).toMatch(/grader/);
    expect(errs({ cert_number: "12345678" }).grader).toMatch(/grader/);
    expect(errs({ grader: "" }, { grader: "PSA", grade: "10" }).grader).toMatch(/grader/);
    expect(upd({ grader: "psa", grade: "9" })).toEqual({ grader: "PSA", grade: "9" });
    expect(upd({ grade: "", cert_number: "", grader: "" }, { grader: "PSA", grade: "9" })).toEqual({
      grade: null,
      cert_number: null,
      grader: null,
    });
  });
  it("cert format", () => {
    expect(upd({ cert_number: " 12345678 " }, psa)).toEqual({ cert_number: "12345678" });
    expect(upd({ cert_number: "0012-3456" }, psa)).toEqual({ cert_number: "0012-3456" });
    expect(errs({ cert_number: "123" }, psa).cert_number).toBeTruthy();
    expect(errs({ cert_number: "12 34 56" }, psa).cert_number).toBeTruthy();
    expect(errs({ cert_number: "x".repeat(25) }, psa).cert_number).toBeTruthy();
  });
});

describe("validateCardPatch: intent / category", () => {
  it("intent sell | hold | null", () => {
    expect(upd({ intent: "sell" })).toEqual({ intent: "sell" });
    expect(upd({ intent: null })).toEqual({ intent: null });
    expect(upd({ intent: "" })).toEqual({ intent: null });
    expect(errs({ intent: "maybe" }).intent).toBeTruthy();
  });
  it("category business | pc only", () => {
    expect(upd({ category: "business" })).toEqual({ category: "business" });
    expect(errs({ category: "riftbound" }).category).toBeTruthy();
    expect(errs({ category: "sealed" }).category).toBeTruthy();
  });
  it("pc forces intent null; pc + a non-null intent is an intent error", () => {
    expect(upd({ category: "pc" }, { intent: "sell", status: "held" })).toEqual({
      category: "pc",
      intent: null,
    });
    expect(errs({ category: "pc", intent: "hold" }).intent).toMatch(/PC/);
    expect(errs({ intent: "sell" }, { category: "pc" }).intent).toMatch(/PC/);
  });
  it("pc on a listed / sold card is a category error", () => {
    expect(errs({ category: "pc" }, { status: "listed" }).category).toBe(PC_STATUS_REASON);
    expect(errs({ category: "pc" }, { status: "sold" }).category).toBe(PC_STATUS_REASON);
    expect(upd({ category: "pc" }, { status: "traded" })).toEqual({ category: "pc", intent: null });
  });
});

describe("validateCardPatch: text and keys", () => {
  it("title required <= 200, others trimmed / blank null / length caps", () => {
    expect(errs({ title: "  " }).title).toMatch(/required/);
    expect(errs({ title: "x".repeat(201) }).title).toBeTruthy();
    expect(upd({ title: "  Wemby  " })).toEqual({ title: "Wemby" });
    expect(upd({ set_name: " Prizm ", player: "" })).toEqual({ set_name: "Prizm", player: null });
    expect(errs({ year: "2023-24 season" }).year).toBeTruthy();
    expect(upd({ year: "2023-24" })).toEqual({ year: "2023-24" });
    expect(errs({ parallel: "x".repeat(121) }).parallel).toBeTruthy();
    expect(errs({ notes: "x".repeat(2001) }).notes).toBeTruthy();
    expect(upd({ notes: "line 1\nline 2 " })).toEqual({ notes: "line 1\nline 2" });
  });
  it("location is trimmed + collapsed, <= 60, blank null", () => {
    expect(upd({ location: "  Binder   A " })).toEqual({ location: "Binder A" });
    expect(upd({ location: "" })).toEqual({ location: null });
    expect(errs({ location: "x".repeat(61) }).location).toBeTruthy();
  });
  it("unknown and protected keys are rejected, never written", () => {
    for (const k of ["user_id", "status", "id", "sku", "sale_transaction_id", "sold_on", "net_cash", "bogus"]) {
      const e = errs({ [k]: "x", title: "ok" });
      expect(e.form, k).toContain(k);
    }
    expect(errs(null).form).toBeTruthy();
    expect(errs([1]).form).toBeTruthy();
  });
  it("an empty patch validates to an empty update", () => {
    expect(upd({})).toEqual({});
  });
});

const CARD: EditableCard = {
  title: "Victor Wembanyama Prizm",
  player: "Victor Wembanyama",
  year: "2023-24",
  set_name: "Prizm",
  card_number: "136",
  parallel: null,
  grader: "PSA",
  grade: "10",
  cert_number: "12345678",
  status: "held",
  category: "business",
  intent: null,
  acquisition_cost: "12", // PostgREST may hand numeric back as a string
  est_value: 45,
  est_value_source: "cdp",
  acquired_on: "2026-09-03",
  location: "Binder A",
  notes: null,
};

describe("buildPatch", () => {
  it("unchanged form → empty patch ('12' vs 12.00, null vs '')", () => {
    const form = formFromCard(CARD);
    expect(form.acquisition_cost).toBe("12.00");
    expect(form.est_value).toBe("45.00");
    expect(form.parallel).toBe("");
    expect(buildPatch(CARD, form)).toEqual({});
    expect(buildPatch(CARD, { ...form, acquisition_cost: "12", est_value: "45.0" })).toEqual({});
    expect(buildPatch(CARD, { ...form, title: " Victor Wembanyama Prizm ", grader: "psa" })).toEqual({});
    expect(buildPatch(CARD, { ...form, location: "Binder  A " })).toEqual({});
    expect(buildPatch(CARD, { ...form, parallel: "   " })).toEqual({});
  });
  it("returns only changed keys; blank → null", () => {
    const form = formFromCard(CARD);
    expect(buildPatch(CARD, { ...form, est_value: "50" })).toEqual({ est_value: "50" });
    expect(buildPatch(CARD, { ...form, acquisition_cost: "" })).toEqual({ acquisition_cost: null });
    expect(buildPatch(CARD, { ...form, intent: "hold", notes: "top loader" })).toEqual({
      intent: "hold",
      notes: "top loader",
    });
  });
  it("an invalid money string counts as a change so validation can flag it", () => {
    const form = formFromCard(CARD);
    expect(buildPatch(CARD, { ...form, acquisition_cost: "12,00" })).toEqual({ acquisition_cost: "12,00" });
  });
  it("formFromCard covers every editable field", () => {
    expect(Object.keys(formFromCard({})).sort()).toEqual([...EDITABLE_FIELDS].sort());
  });
});

describe("mapCardWriteError", () => {
  it("cards_pc_guard (real 027 message) → category", () => {
    const r = mapCardWriteError({
      code: "23514",
      message: "card 5 is personal collection (category pc) and cannot be listed",
      hint: "Change the card's category from pc first, then list or sell it.",
    });
    expect(r.field).toBe("category");
    expect(r.message).toBe(PC_STATUS_REASON);
  });
  it("intent constraints → intent", () => {
    expect(
      mapCardWriteError({
        code: "23514",
        message: 'new row for relation "cards" violates check constraint "cards_intent_null_for_pc"',
      }).field,
    ).toBe("intent");
    expect(
      mapCardWriteError({
        code: "23514",
        message: 'new row for relation "cards" violates check constraint "cards_intent_check"',
      }).field,
    ).toBe("intent");
  });
  it("23505 cert unique → cert_number; sku uniques → form", () => {
    const cert = mapCardWriteError({
      code: "23505",
      message: 'duplicate key value violates unique constraint "cards_cert_uniq"',
      details: "Key (user_id, grader, cert_number)=(…) already exists.",
    });
    expect(cert).toEqual({
      field: "cert_number",
      message: "Another card already has this cert for this grader.",
    });
    for (const c of ["cards_sku_uniq", "cards_cdp_sku_uniq"]) {
      const r = mapCardWriteError({ code: "23505", message: `duplicate key value violates unique constraint "${c}"` });
      expect(r.field).toBeUndefined();
      expect(r.message).toMatch(/SKU/);
    }
  });
  it("sold_cards_have_a_sale → form; 22003 → the money field written", () => {
    expect(
      mapCardWriteError({ code: "23514", message: 'violates check constraint "sold_cards_have_a_sale"' }).field,
    ).toBeUndefined();
    expect(mapCardWriteError({ code: "22003", message: "numeric field overflow" }, ["est_value"]).field).toBe("est_value");
    expect(mapCardWriteError({ code: "22003", message: "numeric field overflow" }).field).toBe("acquisition_cost");
  });
  it("anything else → form-level with the DB message", () => {
    expect(mapCardWriteError({ code: "42501", message: "permission denied" })).toEqual({
      message: "permission denied",
    });
    expect(mapCardWriteError({}).message).toBeTruthy();
  });
});

describe("locations", () => {
  it("unions table, cards and bulk lots; first spelling wins; case-insensitive sort", () => {
    expect(
      locationOptions(
        ["Binder A", "case 2"],
        ["binder a", " Box  1 ", null, "", "   "],
        ["Case 2", "dollar box", undefined],
      ),
    ).toEqual(["Binder A", "Box 1", "case 2", "dollar box"]);
  });
  it("table absent (null) is treated as empty", () => {
    expect(locationOptions(null, ["Box 1"], null)).toEqual(["Box 1"]);
    expect(locationOptions(undefined, undefined, undefined)).toEqual([]);
  });
  it("isMissingTable: 42P01 / PGRST205 only", () => {
    expect(isMissingTable({ code: "42P01" })).toBe(true);
    expect(isMissingTable({ code: "PGRST205" })).toBe(true);
    expect(isMissingTable({ code: "42501" })).toBe(false);
    expect(isMissingTable(null)).toBe(false);
  });
  it("cleanLocationName: trim, collapse, 1-60", () => {
    expect(cleanLocationName("  Binder   A ")).toEqual({ ok: true, name: "Binder A" });
    expect(cleanLocationName("   ").ok).toBe(false);
    expect(cleanLocationName("x".repeat(60)).ok).toBe(true);
    expect(cleanLocationName("x".repeat(61)).ok).toBe(false);
  });
  it("findSpot dedupes ignoring case and spacing", () => {
    expect(findSpot(["Binder A", "Box 1"], " binder  a")).toBe("Binder A");
    expect(findSpot(["Binder A"], "Binder B")).toBeUndefined();
  });
});

describe("chips and dates", () => {
  it("needs cost on any status; needs price only on hand", () => {
    expect(needsCost({ acquisition_cost: null })).toBe(true);
    expect(needsCost({ acquisition_cost: "0.00" })).toBe(false);
    expect(needsPrice({ status: "held", est_value: null })).toBe(true);
    expect(needsPrice({ status: "listed" })).toBe(true);
    expect(needsPrice({ status: "sold", est_value: null })).toBe(false);
    expect(needsPrice({ status: "traded", est_value: null })).toBe(false);
    expect(needsPrice({ status: "held", est_value: 0 })).toBe(false);
  });
  it("pacificToday uses the Los Angeles calendar date", () => {
    expect(pacificToday(new Date("2026-11-29T06:30:00Z"))).toBe("2026-11-28");
    expect(pacificToday(new Date("2026-11-29T08:30:00Z"))).toBe("2026-11-29");
  });
});

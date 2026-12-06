// Sealed add / edit FORM state (Daisy's sealed forms spec, Dec 5 2026). Pure:
// strings in the form, payloads out. No validation rules live here; every
// check is lib/sealedEdit.ts (the server action re-runs the same one). This
// module only decides WHAT to send (only fields that changed), which errors
// to show where, and the small derived read-outs (total, est badge, helpers).
// components/SealedEditor.tsx is the only caller.

import { collapseSpaces, parseMoney } from "@/lib/cardEdit";
import {
  FORM_ERROR,
  MAX_LOT_QTY,
  SEALED_SPORTS,
  centsToMoney,
  moneyToCents,
  shortDate,
  validateSealedAdd,
  validateSealedLotPatch,
  validateSealedUnitPatch,
  type CurrentLotUnit,
  type CurrentSealedUnit,
  type SealedAddInput,
  type SealedField,
  type SealedFieldErrors,
  type SealedLotPatch,
  type SealedUnitPatch,
} from "@/lib/sealedEdit";
import type { SealedViewUnit } from "@/lib/sealedView";
import { money as displayMoney } from "@/lib/dashboard/format";

/** Money in text, the way the Sealed tab shows it: "$1,230.00". Display only. */
export const moneyText = (cents: number) => displayMoney(cents, { signed: false });

/**
 * add      — "+ ADD SEALED": PRODUCT, PURCHASE, VALUE & STATUS, NOTES.
 * lot      — group header pencil: PRODUCT + PURCHASE for every unit.
 * unit     — unit row pencil: VALUE & STATUS, location, notes of one unit.
 * combined — a lot of one: lot + unit sections in one form.
 */
export type SealedFormMode = "add" | "lot" | "unit" | "combined";

export type SealedFormValues = {
  product_name: string;
  year: string;
  manufacturer: string;
  sport: string;
  product_type: string;
  category: string;
  /** add: how many to create; lot: the lot's size (can only go up). */
  qty: string;
  cost_per_unit: string;
  acquired_on: string;
  location: string;
  intent: string;
  status: string;
  est_value: string;
  notes: string;
  list_price: string;
  listed_on: string;
  sold_price: string;
  sold_on: string;
  sold_platform: string;
};

export type FormField = keyof SealedFormValues;

const money = (c: number | null | undefined) => (c == null ? "" : centsToMoney(c));

/** ADD defaults: Business, qty 1, bought today, Held, intent unset. */
export function blankForm(today: string): SealedFormValues {
  return {
    product_name: "",
    year: "",
    manufacturer: "",
    sport: "",
    product_type: "",
    category: "business",
    qty: "1",
    cost_per_unit: "",
    acquired_on: today,
    location: "",
    intent: "",
    status: "held",
    est_value: "",
    notes: "",
    list_price: "",
    listed_on: today,
    sold_price: "",
    sold_on: today,
    // Required with no default: the select starts on "Pick channel".
    sold_platform: "",
  };
}

/**
 * The form as stored. `units` is the whole lot (a lot of one for a standalone
 * unit); `unit` is the one being edited (null for LOT EDIT). Lot location is
 * the shared spot, or "" when the units disagree (left alone unless changed).
 */
export function formFromStored(units: readonly SealedViewUnit[], unit: SealedViewUnit | null, today: string): SealedFormValues {
  const head = unit ?? units[0];
  const spots = new Set(units.map((u) => u.location ?? ""));
  return {
    product_name: head.product_name,
    year: head.year ?? "",
    manufacturer: head.manufacturer ?? "",
    sport: head.sport ?? "",
    product_type: head.product_type,
    category: head.category,
    qty: String(units.length),
    cost_per_unit: money(head.acquisition_cost),
    acquired_on: head.acquired_on ?? "",
    location: unit ? (unit.location ?? "") : spots.size === 1 ? (head.location ?? "") : "",
    intent: unit?.intent ?? "",
    status: unit?.status ?? "held",
    est_value: money(unit?.est_value),
    notes: unit?.notes ?? "",
    list_price: money(unit?.list_price),
    listed_on: unit?.listed_on ?? today,
    sold_price: "",
    sold_on: today,
    // Blank like ADD. A sold unit is final (no Sold on select); its channel
    // lives on the sale transaction, not on sealed_products.
    sold_platform: "",
  };
}

/** Lot units differ on location: the form shows "" and says so. */
export const lotSpotsVary = (units: readonly SealedViewUnit[]) => new Set(units.map((u) => u.location ?? "")).size > 1;

// ----------------------------------------------------------- comparisons
const normText = (s: string) => collapseSpaces(s);
const sameText = (a: string, b: string) => normText(a) === normText(b);
/** "45" and "45.00" are the same amount; unparseable input compares as typed. */
export function sameMoneyText(a: string, b: string): boolean {
  const pa = parseMoney(a);
  const pb = parseMoney(b);
  if ("error" in pa || "error" in pb) return a.trim() === b.trim();
  return pa.value === pb.value;
}

export const isFinal = (status: string) => status === "sold" || status === "opened";

// --------------------------------------------------------------- payloads
/** ADD: the whole form, with the status-only fields of other statuses left out. */
export function addPayload(v: SealedFormValues): SealedAddInput {
  const p: SealedAddInput = {
    product_name: v.product_name,
    year: v.year,
    manufacturer: v.manufacturer,
    sport: v.sport,
    product_type: v.product_type,
    category: v.category,
    qty: v.qty,
    cost_per_unit: v.cost_per_unit,
    acquired_on: v.acquired_on,
    location: v.location,
    intent: v.category === "pc" ? "" : v.intent,
    status: v.status,
    est_value: v.est_value,
    notes: v.notes,
  };
  if (v.status === "listed") Object.assign(p, { list_price: v.list_price, listed_on: v.listed_on });
  if (v.status === "sold") Object.assign(p, { sold_price: v.sold_price, sold_on: v.sold_on, sold_platform: v.sold_platform });
  return p;
}

/**
 * UNIT EDIT: only what changed against `base` (the stored form). A status
 * move carries its own fields; sold / opened units never send a status.
 */
export function unitPayload(v: SealedFormValues, base: SealedFormValues): SealedUnitPatch {
  const p: SealedUnitPatch = {};
  if (!sameMoneyText(v.est_value, base.est_value)) p.est_value = v.est_value;
  // PC has no intent; switching a lot to PC clears it through the lot update.
  if (v.intent !== base.intent && base.category !== "pc" && v.category !== "pc") p.intent = v.intent;
  if (!sameText(v.location, base.location)) p.location = v.location;
  if (v.notes.trim() !== base.notes.trim()) p.notes = v.notes;
  if (isFinal(base.status)) return p;
  if (v.status !== base.status) {
    p.status = v.status;
    if (v.status === "listed") Object.assign(p, { list_price: v.list_price, listed_on: v.listed_on });
    if (v.status === "sold") Object.assign(p, { sold_price: v.sold_price, sold_on: v.sold_on, sold_platform: v.sold_platform });
  } else if (v.status === "listed") {
    if (!sameMoneyText(v.list_price, base.list_price)) p.list_price = v.list_price;
    if (v.listed_on !== base.listed_on) p.listed_on = v.listed_on;
  }
  return p;
}

/**
 * LOT EDIT: changed product / purchase fields, plus add_units = new qty − old.
 * `withLocation` false in the combined form, where location goes per unit.
 */
export function lotPayload(v: SealedFormValues, base: SealedFormValues, withLocation = true): SealedLotPatch {
  const p: SealedLotPatch = {};
  for (const k of ["product_name", "year", "manufacturer"] as const) if (!sameText(v[k], base[k])) p[k] = v[k];
  for (const k of ["sport", "product_type", "category", "acquired_on"] as const) if (v[k] !== base[k]) p[k] = v[k];
  if (!sameMoneyText(v.cost_per_unit, base.cost_per_unit)) p.cost_per_unit = v.cost_per_unit;
  if (withLocation && !sameText(v.location, base.location)) p.location = v.location;
  const grow = Number(v.qty) - Number(base.qty);
  // Not a whole number, or lower than stored: sent as is so the validator says why.
  if (v.qty.trim() !== base.qty) p.add_units = Number.isInteger(grow) ? grow : v.qty;
  return p;
}

/** Fields of `v` that differ from `base` for this mode: empty = not dirty. */
export function formPayloads(mode: SealedFormMode, v: SealedFormValues, base: SealedFormValues) {
  return {
    add: mode === "add" ? addPayload(v) : null,
    lot: mode === "lot" || mode === "combined" ? lotPayload(v, base, mode === "lot") : null,
    unit: mode === "unit" || mode === "combined" ? unitPayload(v, base) : null,
  };
}

/** ADD is dirty once anything differs from the blank form; edits once a payload has keys. */
export function isDirty(mode: SealedFormMode, v: SealedFormValues, base: SealedFormValues): boolean {
  if (mode === "add") return (Object.keys(base) as FormField[]).some((k) => v[k] !== base[k]);
  const p = formPayloads(mode, v, base);
  return Object.keys(p.lot ?? {}).length > 0 || Object.keys(p.unit ?? {}).length > 0;
}

// ------------------------------------------------------- stored → current
const cur = (c: number | null) => (c == null ? null : centsToMoney(c));

export function currentUnit(u: SealedViewUnit): CurrentSealedUnit {
  return {
    status: u.status,
    category: u.category,
    intent: u.intent,
    acquired_on: u.acquired_on,
    est_value: cur(u.est_value),
    location: u.location,
    notes: u.notes,
    list_price: cur(u.list_price),
    listed_on: u.listed_on,
    list_channel: u.list_channel,
  };
}

export function currentLot(units: readonly SealedViewUnit[]): CurrentLotUnit[] {
  return units.map((u) => ({
    id: u.id,
    status: u.status,
    category: u.category,
    intent: u.intent,
    product_name: u.product_name,
    year: u.year,
    manufacturer: u.manufacturer,
    sport: u.sport,
    product_type: u.product_type,
    acquisition_cost: cur(u.acquisition_cost),
    acquired_on: u.acquired_on,
    location: u.location,
    exited_on: u.exited_on,
    opened_on: u.opened_on,
    listed_on: u.listed_on,
  }));
}

// ------------------------------------------------------------- validation
/** Where each error shows. add_units is the qty stepper. */
export function fieldFor(k: string): FormField | typeof FORM_ERROR {
  if (k === "add_units") return "qty";
  if (k === "list_channel") return "list_price";
  if (k === "opened_on") return "status";
  return k in blankForm("") ? (k as FormField) : FORM_ERROR;
}

export type FormErrors = Partial<Record<FormField | typeof FORM_ERROR, string>>;

/** Validator errors keyed by form field (first message wins per field). */
export function toFormErrors(errs: SealedFieldErrors | undefined): FormErrors {
  const out: FormErrors = {};
  for (const [k, msg] of Object.entries(errs ?? {})) {
    if (!msg) continue;
    const f = fieldFor(k);
    if (out[f] == null) out[f] = msg;
  }
  return out;
}

/**
 * Runs the same validators the server runs, for the payloads this mode would
 * send. Context is the stored lot (and unit) the edit is checked against.
 */
export function checkForm(
  mode: SealedFormMode,
  v: SealedFormValues,
  base: SealedFormValues,
  today: string,
  ctx: { units: readonly SealedViewUnit[]; unit: SealedViewUnit | null },
): FormErrors {
  const p = formPayloads(mode, v, base);
  const errs: SealedFieldErrors = {};
  if (p.add) {
    const r = validateSealedAdd(p.add, today);
    if (!r.ok) Object.assign(errs, r.errors);
  }
  if (p.lot && Object.keys(p.lot).length) {
    const r = validateSealedLotPatch(p.lot, today, currentLot(ctx.units));
    if (!r.ok) Object.assign(errs, r.errors);
  }
  if (p.unit && ctx.unit && Object.keys(p.unit).length) {
    // In the combined form a changed purchase date is what the sold / listed
    // date must not precede.
    const c = currentUnit(ctx.unit);
    if (p.lot?.acquired_on && typeof p.lot.acquired_on === "string") c.acquired_on = p.lot.acquired_on;
    const r = validateSealedUnitPatch(p.unit, today, c);
    if (!r.ok) for (const [k, m] of Object.entries(r.errors)) if (!(k in errs)) errs[k as SealedField] = m;
  }
  return toFormErrors(errs);
}

/** Top-to-bottom order of the form: Save focuses the first bad one. */
export const FIELD_ORDER: readonly FormField[] = [
  "product_name", "year", "manufacturer", "sport", "product_type", "category",
  "qty", "cost_per_unit", "acquired_on", "location",
  "intent", "status", "list_price", "listed_on", "sold_price", "sold_on", "sold_platform",
  "est_value", "notes",
];

export function firstBadField(errors: FormErrors): FormField | null {
  return FIELD_ORDER.find((k) => errors[k]) ?? null;
}

/** Field errors only (the form-level one is the banner). */
export function errorCount(errors: FormErrors): number {
  return FIELD_ORDER.filter((k) => errors[k]).length;
}

export const errorSummary = (n: number) => `${n} ${n === 1 ? "field needs" : "fields need"} a fix`;

// ------------------------------------------------------------- read-outs
/** "Total $129.98" / "Total $1,299.80" under cost per unit, or null while qty / cost don't parse. */
export function totalReadout(qty: string, cost: string): string | null {
  const n = Number(qty);
  const c = parseMoney(cost);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LOT_QTY || "error" in c || c.value == null) return null;
  return `Total ${moneyText(n * moneyToCents(c.value))}`;
}

/** Qty stepper: whole numbers between min and max. */
export function stepQty(qty: string, delta: number, min: number, max = MAX_LOT_QTY): string {
  const n = Number.parseInt(qty, 10);
  const next = (Number.isFinite(n) ? n : min) + delta;
  return String(Math.min(max, Math.max(min, next)));
}

/** "Creates 2 units in one lot" (add) / "+1 adds a unit" … (lot). */
export function qtyHelper(mode: "add" | "lot", qty: string, stored: number): string {
  const n = Number.parseInt(qty, 10);
  if (mode === "add") return Number.isFinite(n) && n > 1 ? `Creates ${n} units in one lot` : "Creates 1 unit";
  const grow = Number.isFinite(n) ? n - stored : 0;
  if (grow <= 0) return "+1 adds a unit";
  return `Adds ${grow} ${grow === 1 ? "unit" : "units"} (held, same cost)`;
}

const SOURCE_LABEL: Record<string, string> = { cdp: "Card Dealer Pro", ebay_sold: "eBay sold", manual: "Manual" };

/**
 * Display name for an est_value_source. Never a raw token: known sources are
 * mapped, anything else is humanized ("card_ladder" → "Card ladder").
 */
export function sourceLabel(s: string): string {
  if (SOURCE_LABEL[s]) return SOURCE_LABEL[s];
  const t = s.replace(/_+/g, " ").replace(/\s+/g, " ").trim();
  return t ? t[0].toUpperCase() + t.slice(1) : "Unknown";
}

export type EstInfo = {
  /** Show the violet M and `manualText`. */
  manual: boolean;
  manualText: string | null;
  /** A stored non-manual estimate: "eBay sold $X · Dec 2" and a "Reset to eBay sold" link. */
  source: { label: string; text: string; restore: string; link: string } | null;
  /** The field differs from a stored non-manual value: offer the link. Never for a manual source. */
  canRestore: boolean;
};

/**
 * Est value badge and helper. Typing a value different from the stored one
 * makes it manual (the server stamps manual / today); the stored non-manual
 * value can be put back with one tap, which leaves it untouched on Save.
 */
export function estInfo(value: string, unit: Pick<SealedViewUnit, "est_value" | "est_value_source" | "est_valued_on"> | null): EstInfo {
  const stored = unit?.est_value ?? null;
  const storedText = stored == null ? "" : centsToMoney(stored);
  const src = unit?.est_value_source ?? null;
  const typed = value.trim() !== "";
  const changed = !sameMoneyText(value, storedText);
  const source =
    stored != null && src != null && src !== "manual"
      ? {
          label: sourceLabel(src),
          text: `${sourceLabel(src)} ${moneyText(stored)}${unit?.est_valued_on ? ` · ${shortDate(unit.est_valued_on)}` : ""}`,
          restore: storedText,
          link: `Reset to ${sourceLabel(src)}`,
        }
      : null;
  if (typed && changed) return { manual: true, manualText: "Manual · today", source, canRestore: source != null };
  if (typed && src === "manual") {
    return {
      manual: true,
      manualText: `Manual${unit?.est_valued_on ? ` · ${shortDate(unit.est_valued_on)}` : ""}`,
      source: null,
      canRestore: false,
    };
  }
  return { manual: false, manualText: null, source, canRestore: source != null && changed };
}

/** "List price will be cleared" when the status switch drops it on save. */
export function clearNotice(mode: SealedFormMode, v: SealedFormValues, base: SealedFormValues): string | null {
  const from = mode === "add" ? null : base.status;
  if (v.status !== "listed" && (from === "listed" || (from !== "listed" && v.list_price.trim() !== ""))) {
    return "List price will be cleared";
  }
  if (v.status !== "sold" && v.sold_price.trim() !== "") return "Sold price will be cleared";
  return null;
}

// ----------------------------------------------------------- suggestions
export type ProductSuggestion = Pick<SealedViewUnit, "product_name" | "year" | "manufacturer" | "sport" | "product_type">;

/** Distinct product names (case-insensitive), newest unit's details win; sorted. */
export function productSuggestions(units: readonly SealedViewUnit[]): ProductSuggestion[] {
  const by = new Map<string, SealedViewUnit>();
  for (const u of units) {
    const k = normText(u.product_name).toLowerCase();
    if (!k) continue;
    const had = by.get(k);
    if (!had || u.id > had.id) by.set(k, u);
  }
  return [...by.values()]
    .map(({ product_name, year, manufacturer, sport, product_type }) => ({ product_name, year, manufacturer, sport, product_type }))
    .sort((a, b) => a.product_name.localeCompare(b.product_name));
}

/** The suggestion whose name matches what was typed / picked, if any. */
export function matchSuggestion(list: readonly ProductSuggestion[], name: string): ProductSuggestion | null {
  const k = normText(name).toLowerCase();
  return k ? (list.find((s) => s.product_name.toLowerCase() === k) ?? null) : null;
}

/** Picking a known product pre-fills year, manufacturer, sport and type. */
export function applySuggestion(v: SealedFormValues, s: ProductSuggestion): SealedFormValues {
  return {
    ...v,
    product_name: s.product_name,
    year: s.year ?? "",
    manufacturer: s.manufacturer ?? "",
    sport: s.sport && (SEALED_SPORTS as readonly string[]).includes(s.sport) ? s.sport : v.sport,
    product_type: s.product_type,
  };
}

// ----------------------------------------------------------------- copy
/**
 * UNIT EDIT lot summary, per unit first: { paid: "$410.00 paid", lot: "lot $1,230.00" }.
 * No unit cost: no invented $0.00 (paid null). No known cost in the lot: "cost unknown".
 * The component renders lot on its own line at 390 when it doesn't fit (CSS).
 */
export function lotPaidText(unitCents: number | null, lotCents: number, lotHasCost: boolean): { paid: string | null; lot: string } {
  if (!lotHasCost) return { paid: null, lot: "cost unknown" };
  return { paid: unitCents == null ? null : `${moneyText(unitCents)} paid`, lot: `lot ${moneyText(lotCents)}` };
}

export const unitsWord = (n: number) => `${n} ${n === 1 ? "unit" : "units"}`;
export const addedToast = (n: number) => `Added ${unitsWord(n)}`;
export const deletedToast = (n: number) => `Deleted ${unitsWord(n)}`;

/**
 * Inline delete confirm. A sold unit's sale stays in the ledger (cash really
 * moved; docs/DECISIONS.md), so the warning says that, not "drops out".
 */
export function deleteConfirm(units: readonly Pick<SealedViewUnit, "status">[], lot: boolean): string {
  const head = lot ? `Delete this lot (${unitsWord(units.length)})? This can't be undone.` : "Delete this unit? This can't be undone.";
  const sold = units.filter((u) => u.status === "sold").length;
  if (sold === 0) return head;
  return sold === 1
    ? `${head} Its sale stays in your ledger but will show without a cost.`
    : `${head} Their sales stay in your ledger but will show without a cost.`;
}

/** UNIT EDIT read-only status for a final unit: "Sold · Nov 20". */
export function finalStatusText(u: Pick<SealedViewUnit, "status" | "exited_on" | "opened_on">): string {
  const on = u.status === "sold" ? u.exited_on : u.opened_on;
  const word = u.status === "sold" ? "Sold" : "Opened";
  return on ? `${word} · ${shortDate(on)}` : word;
}

// Sealed product editor rules (schema/028 sealed_products). ONE module, pure,
// no I/O and no server-only import: the phase-2 form imports it to pre-check
// input, and lib/sealedWrites.ts re-runs the same validation before any
// write. Mirrors lib/cardEdit.ts.
//
// Money stays a decimal STRING end to end ("64.99"), never a float. Any
// arithmetic (lot total = qty × unit cost, lot sale = qty × unit price) is
// done in integer cents parsed from that string, never Number("64.99") * n.
//
// Three inputs:
//   SealedAddInput   — "bought N of this": one lot of N units (any status)
//   SealedUnitPatch  — edit ONE unit: est, intent, location, notes, status
//   SealedLotPatch   — edit a whole lot: the product fields, unit cost, grow

import { collapseSpaces, parseDate, parseMoney } from "@/lib/cardEdit";
import type {
  SealedProductCategory,
  SealedProductIntent,
  SealedProductStatus,
  SealedProductType,
} from "@/lib/sealedProducts";

export { pacificToday } from "@/lib/cardEdit";

// ------------------------------------------------------------- vocabulary
export const SEALED_SPORTS = ["baseball", "basketball", "football", "pokemon", "other"] as const;
export type SealedSport = (typeof SEALED_SPORTS)[number];

export const SEALED_TYPES = ["hobby", "blaster", "mega", "pack", "case", "hanger", "other"] as const;

/** Where a unit can be sold / listed: the platform enum minus 'na'. */
export const SEALED_PLATFORMS = ["ebay", "collx", "card_show", "local", "lcs", "online", "other"] as const;
export type SealedPlatform = (typeof SEALED_PLATFORMS)[number];

export const MAX_LOT_QTY = 24;

/** Key for an error that belongs to no single field. */
export const FORM_ERROR = "form";

export type SealedField =
  | "product_name"
  | "year"
  | "manufacturer"
  | "sport"
  | "product_type"
  | "category"
  | "qty"
  | "cost_per_unit"
  | "acquired_on"
  | "location"
  | "intent"
  | "status"
  | "est_value"
  | "notes"
  | "list_price"
  | "listed_on"
  | "list_channel"
  | "sold_price"
  | "sold_on"
  | "sold_platform"
  | "opened_on"
  | "add_units"
  | "hide_stock_image";

export type SealedFieldErrors = Partial<Record<SealedField | typeof FORM_ERROR, string>>;

export const PC_SELL_REASON = "Personal collection units can't be listed or sold";
export const FINAL_REASON: Record<"sold" | "opened", string> = {
  sold: "This unit is sold. Sold is final; its status can't change.",
  opened: "This unit was opened. Opened is final; its status can't change.",
};

// ------------------------------------------------------------------ money
/** "64.99" (as parseMoney returns it, or a PostgREST numeric) → 6499. String math only. */
export function moneyToCents(v: string | number): number {
  const r = parseMoney(v);
  if ("error" in r || r.value == null) throw new Error(`not a money amount: ${String(v)}`);
  const [whole, frac] = r.value.split(".");
  return Number(whole) * 100 + Number(frac);
}

/** 12998 → "129.98". Integer cents in, decimal string out. */
export function centsToMoney(cents: number): string {
  if (!Number.isSafeInteger(cents)) throw new Error(`cents must be an integer (got ${cents})`);
  const neg = cents < 0;
  const a = Math.abs(cents);
  return `${neg ? "-" : ""}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

/** qty × per-unit amount, exactly: lotTotal(2, "64.99") === "129.98". */
export function lotTotal(qty: number, perUnit: string | number): string {
  return centsToMoney(qty * moneyToCents(perUnit));
}

const MAX_CENTS = 9_999_999_999; // numeric(10,2)

// ------------------------------------------------------------------ dates
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-20" → "Nov 20" (Daisy's error copy). Anything else comes back as is. */
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return iso;
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}`;
}

const DATE_LABEL: Record<"listed_on" | "sold_on" | "opened_on", string> = {
  listed_on: "Listed date",
  sold_on: "Sold date",
  opened_on: "Opened date",
};

/** "Sold date can't be before purchase date (Nov 20)". */
export function beforePurchaseMessage(k: "listed_on" | "sold_on" | "opened_on", acquiredOn: string): string {
  return `${DATE_LABEL[k]} can't be before purchase date (${shortDate(acquiredOn)})`;
}

// Field messages Daisy's spec names exactly. Shared by the form and the server.
export const MSG = {
  productName: "Add a product name",
  productType: "Pick a product type",
  cost: "Add the cost per unit ($0 is fine)",
  acquired: "Add the purchase date",
  listPrice: "Add a list price",
  listPricePositive: "List price must be more than $0",
  soldPrice: "Add a sold price",
  /** Sold on is required: no default channel (Daisy #57). */
  soldPlatform: "Pick where it sold",
} as const;

// ---------------------------------------------------------------- parsers
type R<T> = { value: T } | { error: string };
const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const blank = (v: unknown) => v == null || (typeof v === "string" && v.trim() === "");

function text(v: unknown, max: number, label: string, collapse = false): R<string | null> {
  if (v == null) return { value: null };
  if (typeof v !== "string" && typeof v !== "number") return { error: `${label} must be text.` };
  const s = collapse ? collapseSpaces(String(v)) : String(v).trim();
  if (s === "") return { value: null };
  if (s.length > max) return { error: `${label}: ${max} characters at most.` };
  return { value: s };
}

function money(v: unknown, opts: { required?: string; positive?: string } = {}): R<string | null> {
  const r = parseMoney(v);
  if ("error" in r) return r;
  if (r.value == null) return opts.required ? { error: opts.required } : { value: null };
  if (moneyToCents(r.value) > MAX_CENTS) return { error: "Must be under $100,000,000." };
  if (opts.positive && moneyToCents(r.value) <= 0) return { error: opts.positive };
  return { value: r.value };
}

/** A real date, not after today (Pacific). `required` = message when blank. */
function date(v: unknown, today: string, required?: string): R<string | null> {
  const r = parseDate(v, today);
  if ("error" in r) return r;
  if (r.value == null) return required ? { error: required } : { value: null };
  if (r.value > today) return { error: "Can't be in the future." };
  return { value: r.value };
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], msg: string): R<T> {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? { value: v as T } : { error: msg };
}

function year(v: unknown): R<string | null> {
  if (blank(v)) return { value: null };
  const s = String(v).trim();
  return /^\d{4}$/.test(s) ? { value: s } : { error: "Use a 4-digit year like 2025." };
}

function intInRange(v: unknown, lo: number, hi: number, msg: string): R<number> {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi ? { value: n } : { error: msg };
}

function intent(v: unknown): R<SealedProductIntent | null> {
  if (blank(v)) return { value: null };
  return oneOf(v, ["hold", "sell"] as const, "Pick Hold, Sell or None.");
}

function rejectUnknown(raw: Record<string, unknown>, allowed: readonly string[]): string | null {
  const set = new Set(allowed);
  const extra = Object.keys(raw).filter((k) => !set.has(k));
  return extra.length ? `Can't set ${extra.join(", ")} here.` : null;
}

function asObject(raw: unknown): Record<string, unknown> | null {
  return raw != null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

/** Sets errors[k] or out[k] from a parser result. */
function take<O extends object>(
  errors: SealedFieldErrors,
  out: O,
  k: SealedField & keyof O,
  r: R<unknown>,
): void {
  if ("error" in r) errors[k] = r.error;
  else (out as Record<string, unknown>)[k] = r.value;
}

// ====================================================================== ADD

export const ADD_FIELDS = [
  "product_name", "year", "manufacturer", "sport", "product_type", "category", "qty",
  "cost_per_unit", "acquired_on", "location", "intent", "status", "est_value", "notes",
  "list_price", "listed_on", "list_channel", "sold_price", "sold_on", "sold_platform", "opened_on",
] as const;

/** Raw form input for "bought N of this". Strings as typed; "" = null. */
export type SealedAddInput = Partial<Record<(typeof ADD_FIELDS)[number], unknown>>;

/** A validated add: every field normalized; fields foreign to `status` are null. */
export type SealedAdd = {
  product_name: string;
  year: string | null;
  manufacturer: string | null;
  sport: SealedSport | null;
  product_type: SealedProductType;
  category: SealedProductCategory;
  qty: number;
  cost_per_unit: string;
  acquired_on: string;
  location: string | null;
  intent: SealedProductIntent | null;
  status: SealedProductStatus;
  est_value: string | null;
  notes: string | null;
  list_price: string | null;
  listed_on: string | null;
  list_channel: SealedPlatform | null;
  /** PER UNIT. The lot sale row is qty × sold_price. */
  sold_price: string | null;
  sold_on: string | null;
  sold_platform: SealedPlatform | null;
  opened_on: string | null;
};

export type ValidateAddResult = { ok: true; value: SealedAdd } | { ok: false; errors: SealedFieldErrors };

export function validateSealedAdd(raw: unknown, today: string): ValidateAddResult {
  const o = asObject(raw);
  if (!o) return { ok: false, errors: { [FORM_ERROR]: "Nothing to save." } };
  const unknown = rejectUnknown(o, ADD_FIELDS);
  if (unknown) return { ok: false, errors: { [FORM_ERROR]: unknown } };

  const errors: SealedFieldErrors = {};
  const v = {
    list_price: null, listed_on: null, list_channel: null,
    sold_price: null, sold_on: null, sold_platform: null, opened_on: null,
  } as SealedAdd;

  const name = text(o.product_name, 120, "Product name", true);
  if ("error" in name) errors.product_name = name.error;
  else if (name.value == null) errors.product_name = MSG.productName;
  else v.product_name = name.value;

  take(errors, v, "year", year(o.year));
  take(errors, v, "manufacturer", text(o.manufacturer, 60, "Manufacturer", true));
  take(errors, v, "sport", blank(o.sport) ? { value: null } : oneOf(o.sport, SEALED_SPORTS, "Pick a sport."));
  take(errors, v, "product_type", oneOf(o.product_type, SEALED_TYPES, MSG.productType));
  take(errors, v, "category", blank(o.category) ? { value: "business" } : oneOf(o.category, ["business", "pc"] as const, "Pick Business or PC."));
  take(errors, v, "qty", intInRange(o.qty, 1, MAX_LOT_QTY, `How many: a whole number from 1 to ${MAX_LOT_QTY}.`));
  take(errors, v, "cost_per_unit", money(o.cost_per_unit, { required: MSG.cost }));
  take(errors, v, "acquired_on", date(o.acquired_on, today, MSG.acquired));
  take(errors, v, "location", text(o.location, 60, "Location", true));
  take(errors, v, "intent", intent(o.intent));
  take(errors, v, "status", blank(o.status) ? { value: "held" } : oneOf(o.status, ["held", "listed", "opened", "sold"] as const, "Pick a status."));
  take(errors, v, "est_value", money(o.est_value));
  take(errors, v, "notes", text(o.notes, 2000, "Notes"));

  // Status-conditional fields. Anything foreign to the chosen status is
  // dropped (left null) without being looked at.
  const after = (k: "listed_on" | "sold_on" | "opened_on", d: string | null) => {
    if (d != null && v.acquired_on && d < v.acquired_on) errors[k] = beforePurchaseMessage(k, v.acquired_on);
  };
  if (v.status === "listed") {
    take(errors, v, "list_price", money(o.list_price, { required: MSG.listPrice, positive: MSG.listPricePositive }));
    take(errors, v, "listed_on", blank(o.listed_on) ? { value: today } : date(o.listed_on, today));
    take(errors, v, "list_channel", blank(o.list_channel) ? { value: null } : oneOf(o.list_channel, SEALED_PLATFORMS, "Pick where it's listed."));
    after("listed_on", v.listed_on);
  } else if (v.status === "sold") {
    take(errors, v, "sold_price", money(o.sold_price, { required: MSG.soldPrice }));
    take(errors, v, "sold_on", blank(o.sold_on) ? { value: today } : date(o.sold_on, today));
    take(errors, v, "sold_platform", blank(o.sold_platform) ? { error: MSG.soldPlatform } : oneOf(o.sold_platform, SEALED_PLATFORMS, MSG.soldPlatform));
    after("sold_on", v.sold_on);
    if (!errors.sold_price && !errors.qty && v.sold_price != null && v.qty * moneyToCents(v.sold_price) > MAX_CENTS) {
      errors.sold_price = "The lot total must be under $100,000,000.";
    }
  } else if (v.status === "opened") {
    take(errors, v, "opened_on", blank(o.opened_on) ? { value: today } : date(o.opened_on, today));
    after("opened_on", v.opened_on);
  }

  if (v.category === "pc") {
    if (v.intent != null && !errors.intent) errors.intent = "PC units have no Hold / Sell intent.";
    if ((v.status === "listed" || v.status === "sold") && !errors.status) errors.status = PC_SELL_REASON;
  }
  if (!errors.qty && !errors.cost_per_unit && v.qty * moneyToCents(v.cost_per_unit) > MAX_CENTS) {
    errors.cost_per_unit = "The lot total must be under $100,000,000.";
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: v };
}

// ================================================================ UNIT EDIT

export const UNIT_PATCH_FIELDS = [
  "est_value", "intent", "location", "notes", "status",
  "list_price", "listed_on", "list_channel", "sold_price", "sold_on", "sold_platform", "opened_on",
] as const;

/** Raw edit of one unit. Only the keys present are considered. */
export type SealedUnitPatch = Partial<Record<(typeof UNIT_PATCH_FIELDS)[number], unknown>>;

/** The stored unit a patch is checked against. Money as PostgREST returns it. */
export type CurrentSealedUnit = {
  status: SealedProductStatus | string;
  category: SealedProductCategory | string;
  intent: string | null;
  acquired_on: string | null;
  est_value?: string | number | null;
  location?: string | null;
  notes?: string | null;
  list_price?: string | number | null;
  listed_on?: string | null;
  list_channel?: string | null;
};

/** Columns written by a plain update (never status sold / opened: those go through RPCs). */
export type SealedUnitUpdate = {
  est_value?: string | null;
  est_value_source?: string | null;
  est_valued_on?: string | null;
  intent?: SealedProductIntent | null;
  location?: string | null;
  notes?: string | null;
  status?: "held" | "listed";
  list_price?: string | null;
  listed_on?: string | null;
  list_channel?: SealedPlatform | null;
};

/** A status change that must go through an RPC (writes cash or is final). */
export type SealedUnitAction =
  | { kind: "sell"; price: string; on: string; platform: SealedPlatform }
  | { kind: "open"; on: string };

export type ValidateUnitResult =
  | { ok: true; update: SealedUnitUpdate; action: SealedUnitAction | null }
  | { ok: false; errors: SealedFieldErrors };

/** Which status moves are allowed. sold and opened are final. */
export const SEALED_TRANSITIONS: Record<SealedProductStatus, readonly SealedProductStatus[]> = {
  held: ["listed", "opened", "sold"],
  listed: ["held", "opened", "sold"],
  sold: [],
  opened: [],
};

export function canTransition(from: string, to: string): boolean {
  if (from === to) return true;
  return (SEALED_TRANSITIONS[from as SealedProductStatus] ?? []).includes(to as SealedProductStatus);
}

const sameMoney = (a: unknown, b: unknown) => {
  if (a == null || a === "" || b == null || b === "") return (a == null || a === "") && (b == null || b === "");
  try {
    return moneyToCents(a as string) === moneyToCents(b as string);
  } catch {
    return false;
  }
};
const sameText = (a: unknown, b: unknown) => (a == null || a === "" ? null : String(a)) === (b == null || b === "" ? null : String(b));

/**
 * Validates an edit of one unit against its stored row. Returns the plain
 * column update (ONLY columns whose value actually changes) and, for sold /
 * opened, the RPC to call. Unknown keys are rejected; status-conditional
 * fields that don't apply (sold_price without a sale, ...) are dropped.
 */
export function validateSealedUnitPatch(
  raw: unknown,
  today: string,
  current: CurrentSealedUnit,
): ValidateUnitResult {
  const o = asObject(raw);
  if (!o) return { ok: false, errors: { [FORM_ERROR]: "Nothing to save." } };
  const unknown = rejectUnknown(o, UNIT_PATCH_FIELDS);
  if (unknown) return { ok: false, errors: { [FORM_ERROR]: unknown } };

  const errors: SealedFieldErrors = {};
  const u: SealedUnitUpdate = {};
  let action: SealedUnitAction | null = null;
  const pc = current.category === "pc";
  const from = String(current.status);

  if (has(o, "est_value")) {
    const r = money(o.est_value);
    if ("error" in r) errors.est_value = r.error;
    else if (!sameMoney(r.value, current.est_value)) {
      u.est_value = r.value;
      u.est_value_source = r.value == null ? null : "manual";
      u.est_valued_on = r.value == null ? null : today;
    }
  }
  if (has(o, "intent")) {
    const r = pc ? { value: null } : intent(o.intent); // pc: forced null
    if ("error" in r) errors.intent = r.error;
    else if (!sameText(r.value, current.intent)) u.intent = r.value;
  }
  if (has(o, "location")) {
    const r = text(o.location, 60, "Location", true);
    if ("error" in r) errors.location = r.error;
    else if (!sameText(r.value, current.location)) u.location = r.value;
  }
  if (has(o, "notes")) {
    const r = text(o.notes, 2000, "Notes");
    if ("error" in r) errors.notes = r.error;
    else if (!sameText(r.value, current.notes)) u.notes = r.value;
  }

  const to = has(o, "status") && !blank(o.status) ? String(o.status) : from;
  if (!["held", "listed", "sold", "opened"].includes(to)) {
    errors.status = "Pick a status.";
  } else if (to !== from && (from === "sold" || from === "opened")) {
    errors.status = FINAL_REASON[from];
  } else if (!canTransition(from, to)) {
    errors.status = `Can't go from ${from} to ${to}.`;
  } else if (pc && (to === "listed" || to === "sold") && to !== from) {
    errors.status = PC_SELL_REASON;
  } else {
    const notBefore = (k: "listed_on" | "sold_on" | "opened_on", d: string | null) => {
      if (d != null && current.acquired_on && d < current.acquired_on) errors[k] = beforePurchaseMessage(k, current.acquired_on);
    };
    if (to === "listed") {
      // held → listed, or editing the ask of a listed unit.
      const listing = from !== "listed";
      if (listing || has(o, "list_price")) {
        const r = money(o.list_price, { required: MSG.listPrice, positive: MSG.listPricePositive });
        if ("error" in r) errors.list_price = r.error;
        else if (listing || !sameMoney(r.value, current.list_price)) u.list_price = r.value;
      }
      if (listing || has(o, "listed_on")) {
        const r = blank(o.listed_on) ? { value: listing ? today : (current.listed_on ?? today) } : date(o.listed_on, today);
        if ("error" in r) errors.listed_on = r.error;
        else {
          notBefore("listed_on", r.value);
          if (listing || !sameText(r.value, current.listed_on)) u.listed_on = r.value;
        }
      }
      if (has(o, "list_channel")) {
        const r = blank(o.list_channel) ? { value: null } : oneOf(o.list_channel, SEALED_PLATFORMS, "Pick where it's listed.");
        if ("error" in r) errors.list_channel = r.error;
        else if (listing || !sameText(r.value, current.list_channel)) u.list_channel = r.value;
      }
      if (listing) u.status = "listed";
    } else if (to === "held" && from === "listed") {
      u.status = "held";
      u.list_price = null;
      u.listed_on = null;
      u.list_channel = null;
    } else if (to === "sold" && from !== "sold") {
      const price = money(o.sold_price, { required: MSG.soldPrice });
      const on = blank(o.sold_on) ? { value: today } : date(o.sold_on, today);
      const plat = blank(o.sold_platform) ? { error: MSG.soldPlatform } : oneOf(o.sold_platform, SEALED_PLATFORMS, MSG.soldPlatform);
      if ("error" in price) errors.sold_price = price.error;
      if ("error" in on) errors.sold_on = on.error;
      else notBefore("sold_on", on.value);
      if ("error" in plat) errors.sold_platform = plat.error;
      if (!("error" in price) && !("error" in on) && !("error" in plat)) {
        action = { kind: "sell", price: price.value!, on: on.value!, platform: plat.value };
      }
    } else if (to === "opened" && from !== "opened") {
      const on = blank(o.opened_on) ? { value: today } : date(o.opened_on, today);
      if ("error" in on) errors.opened_on = on.error;
      else {
        notBefore("opened_on", on.value);
        action = { kind: "open", on: on.value! };
      }
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, update: u, action };
}

// ================================================================= LOT EDIT

export const LOT_PATCH_FIELDS = [
  "product_name", "year", "manufacturer", "sport", "product_type", "category",
  "cost_per_unit", "acquired_on", "location", "add_units", "hide_stock_image",
] as const;

/** Raw edit of a whole lot. Applies to every unit, sold ones included. */
export type SealedLotPatch = Partial<Record<(typeof LOT_PATCH_FIELDS)[number], unknown>>;

/** Columns a lot edit writes on every unit. */
export type SealedLotUpdate = {
  product_name?: string;
  year?: string | null;
  manufacturer?: string | null;
  sport?: SealedSport | null;
  product_type?: SealedProductType;
  category?: SealedProductCategory;
  intent?: null;
  acquisition_cost?: string;
  acquired_on?: string;
  location?: string | null;
  /** Hides the lot's STOCK photo (schema/034); never an owner upload. */
  hide_stock_image?: boolean;
};

/** One stored unit of the lot, as the lot validator needs it. */
export type CurrentLotUnit = {
  id: number;
  status: string;
  category: string;
  intent: string | null;
  product_name: string;
  year: string | null;
  manufacturer: string | null;
  sport: string | null;
  product_type: string;
  acquisition_cost: string | number | null;
  acquired_on: string | null;
  location: string | null;
  exited_on: string | null;
  opened_on: string | null;
  listed_on?: string | null;
  /** schema/034; absent on rows read before 034 = false. */
  hide_stock_image?: boolean | null;
};

export type ValidateLotResult =
  | { ok: true; update: SealedLotUpdate; addUnits: number }
  | { ok: false; errors: SealedFieldErrors };

/**
 * Validates a lot edit against its stored units. A column goes into the
 * update only if at least one unit doesn't already hold the new value.
 * add_units only grows the lot (0 = none); the lot may not pass MAX_LOT_QTY.
 */
export function validateSealedLotPatch(
  raw: unknown,
  today: string,
  units: readonly CurrentLotUnit[],
): ValidateLotResult {
  const o = asObject(raw);
  if (!o) return { ok: false, errors: { [FORM_ERROR]: "Nothing to save." } };
  const unknown = rejectUnknown(o, LOT_PATCH_FIELDS);
  if (unknown) return { ok: false, errors: { [FORM_ERROR]: unknown } };
  if (units.length === 0) return { ok: false, errors: { [FORM_ERROR]: "Lot not found." } };

  const errors: SealedFieldErrors = {};
  const v: Record<string, unknown> = {};
  const put = (k: SealedField, r: R<unknown>) => {
    if ("error" in r) errors[k] = r.error;
    else v[k] = r.value;
  };
  if (has(o, "product_name")) {
    const r = text(o.product_name, 120, "Product name", true);
    if ("error" in r) errors.product_name = r.error;
    else if (r.value == null) errors.product_name = MSG.productName;
    else v.product_name = r.value;
  }
  if (has(o, "year")) put("year", year(o.year));
  if (has(o, "manufacturer")) put("manufacturer", text(o.manufacturer, 60, "Manufacturer", true));
  if (has(o, "sport")) put("sport", blank(o.sport) ? { value: null } : oneOf(o.sport, SEALED_SPORTS, "Pick a sport."));
  if (has(o, "product_type")) put("product_type", oneOf(o.product_type, SEALED_TYPES, MSG.productType));
  if (has(o, "category")) put("category", oneOf(o.category, ["business", "pc"] as const, "Pick Business or PC."));
  if (has(o, "cost_per_unit")) put("cost_per_unit", money(o.cost_per_unit, { required: MSG.cost }));
  if (has(o, "acquired_on")) put("acquired_on", date(o.acquired_on, today, MSG.acquired));
  if (has(o, "location")) put("location", text(o.location, 60, "Location", true));
  if (has(o, "hide_stock_image")) {
    if (typeof o.hide_stock_image === "boolean") v.hide_stock_image = o.hide_stock_image;
    else errors.hide_stock_image = "Hide stock photo must be true or false.";
  }
  let addUnits = 0;
  if (has(o, "add_units") && !blank(o.add_units)) {
    const room = MAX_LOT_QTY - units.length;
    const r = intInRange(o.add_units, 0, Math.max(room, 0), room > 0 ? `Add 0 to ${room} more (a lot holds at most ${MAX_LOT_QTY}).` : `This lot already has ${MAX_LOT_QTY} units.`);
    if ("error" in r) errors.add_units = r.error;
    else addUnits = r.value;
  }

  if (v.category === "pc" && units.some((x) => x.status === "listed" || x.status === "sold")) {
    errors.category = "A lot with listed or sold units can't be personal collection. Change their status first.";
  }
  if (typeof v.acquired_on === "string") {
    const d = v.acquired_on;
    const later = units.some((x) => [x.exited_on, x.opened_on, x.listed_on].some((e) => e != null && e < d));
    if (later) errors.acquired_on = "A unit in this lot was listed, sold or opened before that date.";
  }

  if (Object.keys(errors).length) return { ok: false, errors };

  // Only columns some unit doesn't already hold.
  const update: SealedLotUpdate = {};
  const differs = (col: keyof CurrentLotUnit, val: unknown, isMoney = false) =>
    units.some((x) => !(isMoney ? sameMoney(x[col], val) : sameText(x[col], val)));
  for (const k of ["product_name", "year", "manufacturer", "sport", "product_type", "category", "acquired_on", "location"] as const) {
    if (k in v && differs(k, v[k])) (update as Record<string, unknown>)[k] = v[k];
  }
  if ("cost_per_unit" in v && differs("acquisition_cost", v.cost_per_unit, true)) {
    update.acquisition_cost = v.cost_per_unit as string;
  }
  if (typeof v.hide_stock_image === "boolean" && units.some((x) => (x.hide_stock_image ?? false) !== v.hide_stock_image)) {
    update.hide_stock_image = v.hide_stock_image;
  }
  // sealed_products_intent_null_for_pc: a pc lot has no plan.
  if (v.category === "pc" && units.some((x) => x.intent != null)) update.intent = null;

  return { ok: true, update, addUnits };
}

// ================================================================= LOT SALE

export const LOT_SALE_FIELDS = ["qty", "sold_price", "sold_on", "sold_platform"] as const;

/** "Sold N of this lot": qty defaults to every unit on hand; price is PER UNIT. */
export type SealedLotSaleInput = Partial<Record<(typeof LOT_SALE_FIELDS)[number], unknown>>;

export type SealedLotSale = {
  qty: number;
  /** qty × per-unit price, exact cents, as a decimal string: the sale row's item_amount. */
  item_amount: string;
  sold_on: string;
  sold_platform: SealedPlatform;
};

export type ValidateLotSaleResult = { ok: true; value: SealedLotSale } | { ok: false; errors: SealedFieldErrors };

/** Validates selling N on-hand units of a lot as ONE sale (sell_sealed_lot). */
export function validateSealedLotSale(
  raw: unknown,
  today: string,
  units: readonly Pick<CurrentLotUnit, "status" | "category" | "acquired_on">[],
): ValidateLotSaleResult {
  const o = asObject(raw);
  if (!o) return { ok: false, errors: { [FORM_ERROR]: "Nothing to save." } };
  const unknown = rejectUnknown(o, LOT_SALE_FIELDS);
  if (unknown) return { ok: false, errors: { [FORM_ERROR]: unknown } };
  const onHand = units.filter((u) => u.status === "held" || u.status === "listed");
  if (onHand.length === 0) return { ok: false, errors: { [FORM_ERROR]: "No units of this lot are on hand." } };

  const errors: SealedFieldErrors = {};
  const v = {} as { qty: number; sold_price: string; sold_on: string; sold_platform: SealedPlatform };
  take(errors, v, "qty", blank(o.qty) ? { value: onHand.length } : intInRange(o.qty, 1, onHand.length, `Sell 1 to ${onHand.length}.`));
  take(errors, v, "sold_price", money(o.sold_price, { required: MSG.soldPrice }));
  take(errors, v, "sold_on", blank(o.sold_on) ? { value: today } : date(o.sold_on, today));
  take(errors, v, "sold_platform", blank(o.sold_platform) ? { error: MSG.soldPlatform } : oneOf(o.sold_platform, SEALED_PLATFORMS, MSG.soldPlatform));
  const latest = onHand.reduce<string | null>((m, u) => (u.acquired_on != null && (m == null || u.acquired_on > m) ? u.acquired_on : m), null);
  if (!errors.sold_on && latest != null && v.sold_on < latest) {
    errors.sold_on = beforePurchaseMessage("sold_on", latest);
  }
  if (onHand.some((u) => u.category === "pc")) errors.status = PC_SELL_REASON;
  if (!errors.qty && !errors.sold_price && v.qty * moneyToCents(v.sold_price) > MAX_CENTS) {
    errors.sold_price = "The lot total must be under $100,000,000.";
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: { qty: v.qty, item_amount: lotTotal(v.qty, v.sold_price), sold_on: v.sold_on, sold_platform: v.sold_platform },
  };
}

// --------------------------------------------------------------- results
// Kept here, not in the "use server" file: that file may export functions only.

export type SealedFail = { ok: false; error?: string; errors?: SealedFieldErrors };
export type SealedResult<T extends object> = ({ ok: true } & T) | SealedFail;

// ------------------------------------------------------------ DB error map

export type DbError = { code?: string | null; message?: string | null; details?: string | null; hint?: string | null };

/**
 * A Postgres / PostgREST write error → the field to show it under (if any)
 * and a one-line message. `fields` are the keys of the attempted write.
 */
export function mapSealedWriteError(
  err: DbError,
  fields: readonly string[] = [],
): { field?: SealedField | typeof FORM_ERROR; message: string } {
  const code = err.code ?? "";
  const msg = err.message ?? "";
  if (code === "23514" && /personal collection/i.test(msg)) {
    return fields.includes("category")
      ? { field: "category", message: "Listed or sold units can't be personal collection. Change their status first." }
      : { field: "status", message: PC_SELL_REASON };
  }
  if (code === "23514" && /intent_null_for_pc/.test(`${msg} ${err.details ?? ""}`)) {
    return { field: "intent", message: "PC units have no Hold / Sell intent." };
  }
  if (code === "23505") return { field: FORM_ERROR, message: "That would duplicate an existing unit (same SKU)." };
  if (code === "22003") {
    const f = (["cost_per_unit", "acquisition_cost", "est_value", "list_price", "sold_price"] as const).find((k) => fields.includes(k));
    return { field: f === "acquisition_cost" ? "cost_per_unit" : f, message: "Must be under $100,000,000." };
  }
  // RAISE EXCEPTION in the sell / open functions: written for people.
  if (code === "P0001" && msg) return { message: msg };
  return { message: "Couldn't save the sealed product." };
}

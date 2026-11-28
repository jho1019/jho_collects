// Card editor rules (/inventory). ONE module, pure, no I/O and no server-only
// import: the client form uses it to build the patch and pre-check it, and
// the updateCard server action (app/(app)/inventory/actions.ts) re-runs the
// same validation before the write. See docs/DECISIONS.md, "Card editor
// writes only changed fields, through the user's session".
//
// Money stays a decimal STRING end to end ("12.50"), never a float: PostgREST
// accepts it for numeric(10,2) and nothing is rounded on the way.

import { isOnHand } from "@/lib/inventoryGroups";

/** Editable columns, in form order. Nothing else can be written from here. */
export const EDITABLE_FIELDS = [
  "acquisition_cost",
  "acquired_on",
  "est_value",
  "intent",
  "category",
  "grader",
  "grade",
  "cert_number",
  "location",
  "notes",
  "title",
  "set_name",
  "card_number",
  "parallel",
  "year",
  "player",
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

/** Fields that live in the collapsed Details group (auto-opened on error). */
export const DETAIL_FIELDS: readonly EditableField[] = [
  "location",
  "notes",
  "title",
  "set_name",
  "card_number",
  "parallel",
  "year",
  "player",
];

/** Key for an error that belongs to no single field. */
export const FORM_ERROR = "form";

/** Column list for /inventory and the updateCard return row. */
export const CARD_COLUMNS =
  "id, title, player, year, set_name, card_number, parallel, grader, grade, cert_number, status, category, intent, sku, acquisition_cost, est_value, est_value_source, est_valued_on, acquired_on, exited_on, is_opening_stock, location, notes";

export const GRADER_SUGGESTIONS = ["PSA", "BGS", "SGC", "CGC", "HGA", "CSG"] as const;

export type CardUpdate = {
  acquisition_cost?: string | null;
  acquired_on?: string | null;
  est_value?: string | null;
  est_value_source?: string | null;
  est_valued_on?: string | null;
  intent?: "sell" | "hold" | null;
  category?: "business" | "pc";
  grader?: string | null;
  grade?: string | null;
  cert_number?: string | null;
  location?: string | null;
  notes?: string | null;
  title?: string;
  set_name?: string | null;
  card_number?: string | null;
  parallel?: string | null;
  year?: string | null;
  player?: string | null;
};

export type FieldErrors = Partial<Record<EditableField | typeof FORM_ERROR, string>>;

export type ValidateResult =
  | { ok: true; update: CardUpdate }
  | { ok: false; errors: FieldErrors };

/** The stored values a patch is checked against (cross-field rules). */
export type CurrentCard = {
  status?: string | null;
  category?: string | null;
  intent?: string | null;
  grader?: string | null;
  grade?: string | null;
  cert_number?: string | null;
};

/** What the editor reads off a card row. Values as PostgREST returns them. */
export type EditableCard = CurrentCard & {
  [K in EditableField]?: unknown;
} & { est_value_source?: string | null };

/** Form state: every field as a string, "" = null. */
export type FormValues = Record<EditableField, string>;

/** Server action results (kept here: a "use server" file exports functions only). */
export type UpdateCardResult<C = Record<string, unknown>> =
  | { ok: true; card: C }
  | { ok: false; error?: string; errors?: FieldErrors };

export type AddLocationResult =
  | { ok: true; name: string; persisted: boolean }
  | { ok: false; error: string };

// ------------------------------------------------------------------ helpers

/** Today's calendar date in America/Los_Angeles, YYYY-MM-DD. */
export function pacificToday(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
}

/** Trim and collapse inner whitespace. */
export function collapseSpaces(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

/** A spot name as stored: trimmed, collapsed, 1-60 chars. */
export function cleanLocationName(
  raw: unknown,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "Enter a spot name." };
  const name = collapseSpaces(raw);
  if (name === "") return { ok: false, error: "Enter a spot name." };
  if (name.length > 60) return { ok: false, error: "Keep spot names to 60 characters." };
  return { ok: true, name };
}

const MONEY_RE = /^(\d+(\.\d{0,2})?|\.\d{1,2})$/;

/**
 * Parses a money input: "12", "12.5", "$12.50", 12.5. Returns the fixed
 * 2-decimal string, null for blank, or an error message. Commas are
 * rejected, not stripped ("1,234" might be a typo for 1.234).
 */
export function parseMoney(v: unknown): { value: string | null } | { error: string } {
  if (v == null) return { value: null };
  let s: string;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { error: "Enter an amount like 12.50." };
    s = String(v);
  } else if (typeof v === "string") {
    s = v.trim().replace(/^\$\s*/, "");
  } else {
    return { error: "Enter an amount like 12.50." };
  }
  if (s === "") return { value: null };
  if (s.startsWith("-")) return { error: "Can't be negative." };
  if (/e/i.test(s)) return { error: "Enter an amount like 12.50." };
  if (!MONEY_RE.test(s)) {
    if (/^\d*\.\d{3,}$/.test(s)) return { error: "At most 2 decimal places." };
    return { error: "Enter an amount like 12.50." };
  }
  const [whole, frac = ""] = s.split(".");
  const intPart = (whole.replace(/^0+(?=\d)/, "") || "0");
  if (intPart.length > 8) return { error: "Must be under $100,000,000." };
  return { value: `${intPart}.${frac.padEnd(2, "0")}` };
}

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** A real calendar date YYYY-MM-DD, 1990-01-01 .. today + 1 day. */
export function parseDate(v: unknown, today: string): { value: string | null } | { error: string } {
  if (v == null) return { value: null };
  if (typeof v !== "string") return { error: "Use a date like 2026-11-28." };
  const s = v.trim();
  if (s === "") return { value: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { error: "Use a date like 2026-11-28." };
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { error: "That date doesn't exist." };
  }
  if (s < "1990-01-01") return { error: "Too far back (before 1990)." };
  if (s > addDays(today, 1)) return { error: "Can't be in the future." };
  return { value: s };
}

function text(
  v: unknown,
  max: number,
  label: string,
  opts: { collapse?: boolean } = {},
): { value: string | null } | { error: string } {
  if (v == null) return { value: null };
  if (typeof v !== "string" && typeof v !== "number") return { error: `${label} must be text.` };
  const s = opts.collapse ? collapseSpaces(String(v)) : String(v).trim();
  if (s === "") return { value: null };
  if (s.length > max) return { error: `${label}: ${max} characters at most.` };
  return { value: s };
}

const GRADE_RE = /^(10|[1-9](\.5)?)$/;
const CERT_RE = /^[A-Za-z0-9-]{4,24}$/;
const GRADER_RE = /^[A-Z0-9]{1,12}$/;

// --------------------------------------------------------------- validation

/**
 * Whitelists and validates a patch of editable fields. Unknown keys
 * (user_id, id, status, sku, sale fields, anything else) are rejected, not
 * dropped, so a tampered request fails loudly. `current` is the stored card
 * for the cross-field rules (grade/cert need a grader, PC has no intent).
 */
export function validateCardPatch(
  raw: unknown,
  today: string,
  current: CurrentCard = {},
): ValidateResult {
  const errors: FieldErrors = {};
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: { [FORM_ERROR]: "Nothing to save." } };
  }
  const patch = raw as Record<string, unknown>;
  const allowed = new Set<string>(EDITABLE_FIELDS);
  const unknown = Object.keys(patch).filter((k) => !allowed.has(k));
  if (unknown.length) {
    return {
      ok: false,
      errors: { [FORM_ERROR]: `Can't edit ${unknown.join(", ")} here.` },
    };
  }
  const has = (k: EditableField) => Object.prototype.hasOwnProperty.call(patch, k);
  const update: CardUpdate = {};

  for (const k of ["acquisition_cost", "est_value"] as const) {
    if (!has(k)) continue;
    const r = parseMoney(patch[k]);
    if ("error" in r) errors[k] = r.error;
    else update[k] = r.value;
  }
  if (has("est_value") && !errors.est_value) {
    const cleared = update.est_value == null;
    update.est_value_source = cleared ? null : "manual";
    update.est_valued_on = cleared ? null : today;
  }

  if (has("acquired_on")) {
    const r = parseDate(patch.acquired_on, today);
    if ("error" in r) errors.acquired_on = r.error;
    else update.acquired_on = r.value;
  }

  if (has("intent")) {
    const v = patch.intent;
    if (v == null || v === "") update.intent = null;
    else if (v === "sell" || v === "hold") update.intent = v;
    else errors.intent = "Pick Sell, Hold or None.";
  }

  if (has("category")) {
    const v = patch.category;
    if (v === "business" || v === "pc") update.category = v;
    else errors.category = "Pick Business or PC.";
  }

  if (has("grader")) {
    if (patch.grader != null && typeof patch.grader !== "string") {
      errors.grader = "Grader must be text.";
    } else {
      const s = (patch.grader ?? "").trim().toUpperCase();
      if (s === "") update.grader = null;
      else if (!GRADER_RE.test(s)) errors.grader = "Letters and digits only, up to 12 (e.g. PSA).";
      else update.grader = s;
    }
  }

  if (has("grade")) {
    const v = patch.grade;
    const s = v == null ? "" : String(v).trim();
    if (s === "") update.grade = null;
    else if (!GRADE_RE.test(s)) errors.grade = "Grade 1-10, halves allowed (e.g. 9.5).";
    else update.grade = s;
  }

  if (has("cert_number")) {
    const v = patch.cert_number;
    const s = v == null ? "" : String(v).trim();
    if (s === "") update.cert_number = null;
    else if (!CERT_RE.test(s)) errors.cert_number = "4-24 letters, digits or dashes.";
    else update.cert_number = s;
  }

  if (has("title")) {
    const r = text(patch.title, 200, "Title");
    if ("error" in r) errors.title = r.error;
    else if (r.value == null) errors.title = "Title is required.";
    else update.title = r.value;
  }
  for (const [k, max, label] of [
    ["set_name", 120, "Set"],
    ["card_number", 120, "Card #"],
    ["parallel", 120, "Parallel"],
    ["year", 12, "Year"],
    ["player", 120, "Player"],
    ["notes", 2000, "Notes"],
  ] as const) {
    if (!has(k)) continue;
    const r = text(patch[k], max, label);
    if ("error" in r) errors[k] = r.error;
    else update[k] = r.value;
  }
  if (has("location")) {
    const r = text(patch.location, 60, "Location", { collapse: true });
    if ("error" in r) errors.location = r.error;
    else update.location = r.value;
  }

  // ---- cross-field rules, against the stored card where the patch is silent
  const category = has("category") ? update.category : current.category;
  if (category === "pc") {
    if (has("intent") && update.intent != null) {
      errors.intent = "PC cards have no Sell / Hold intent.";
    } else if (has("category") || current.intent != null) {
      // cards_intent_null_for_pc: moving to PC clears the plan.
      update.intent = null;
    }
    if (has("category") && (current.status === "listed" || current.status === "sold")) {
      errors.category = PC_STATUS_REASON;
    }
  }

  if (has("grader") || has("grade") || has("cert_number")) {
    const grader = has("grader") ? update.grader : current.grader;
    const grade = has("grade") ? update.grade : current.grade;
    const cert = has("cert_number") ? update.cert_number : current.cert_number;
    if (!errors.grader && !grader && (grade || cert)) {
      errors.grader = "Add the grader for this grade / cert.";
    }
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, update };
}

export const PC_STATUS_REASON =
  "Listed or sold cards can't be personal collection. Change status first.";

// --------------------------------------------------------------- form state

function moneyText(v: unknown): string {
  if (v == null || v === "") return "";
  const r = parseMoney(v);
  return "value" in r ? (r.value ?? "") : String(v);
}

/** The card's stored values as form strings ("" = null; money as "12.50"). */
export function formFromCard(card: EditableCard): FormValues {
  const out = {} as FormValues;
  for (const k of EDITABLE_FIELDS) {
    const v = card[k];
    out[k] =
      k === "acquisition_cost" || k === "est_value"
        ? moneyText(v)
        : v == null
          ? ""
          : String(v);
  }
  return out;
}

/** Normalized comparison key for one field ("" and null agree, "12" = 12.00). */
function norm(k: EditableField, v: unknown): string {
  if (v == null) return "";
  if (k === "acquisition_cost" || k === "est_value") {
    const r = parseMoney(v);
    return "value" in r ? (r.value ?? "") : String(v).trim();
  }
  if (k === "grader") return String(v).trim().toUpperCase();
  if (k === "location") return collapseSpaces(String(v));
  if (k === "notes" || k === "title") return String(v).trim();
  return String(v).trim();
}

/**
 * Only the fields whose normalized value differs from the stored card. The
 * client sends exactly this; an empty object means nothing to save. Values
 * are the form's own strings ("" → null for intent / blanks); the server
 * validates and normalizes them.
 */
export function buildPatch(original: EditableCard, form: FormValues): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const k of EDITABLE_FIELDS) {
    if (norm(k, original[k]) === norm(k, form[k])) continue;
    const v = form[k];
    patch[k] = v.trim() === "" ? null : v;
  }
  return patch;
}

// ------------------------------------------------------------ DB error map

export type DbError = {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
  constraint?: string | null;
};

const MONEY_FIELDS = ["acquisition_cost", "est_value"] as const;

/**
 * A Postgres / PostgREST write error → the field to show it under (if any)
 * and a one-line message. `fields` are the keys of the attempted update, used
 * to point a numeric overflow at the money field that was written.
 */
export function mapCardWriteError(
  err: DbError,
  fields: readonly string[] = [],
): { field?: EditableField; message: string } {
  const code = err.code ?? "";
  const msg = err.message ?? "";
  const hay = `${msg} ${err.details ?? ""}`;
  const constraint =
    err.constraint ?? hay.match(/constraint "([^"]+)"/)?.[1] ?? null;
  const is = (name: string) => constraint === name || hay.includes(name);

  if (code === "23514" && /personal collection/i.test(msg)) {
    return { field: "category", message: PC_STATUS_REASON };
  }
  if (is("cards_intent_null_for_pc")) {
    return { field: "intent", message: "PC cards have no Sell / Hold intent." };
  }
  if (is("cards_intent_check")) {
    return { field: "intent", message: "Pick Sell, Hold or None." };
  }
  if (code === "23505" && is("cards_cert_uniq")) {
    return {
      field: "cert_number",
      message: "Another card already has this cert for this grader.",
    };
  }
  if (code === "23505" && (is("cards_cdp_sku_uniq") || is("cards_sku_uniq"))) {
    return { message: "Another card already has this SKU." };
  }
  if (is("sold_cards_have_a_sale")) {
    return { message: "A sold card must keep its sale row." };
  }
  if (code === "22003") {
    const field = MONEY_FIELDS.find((f) => fields.includes(f)) ?? "acquisition_cost";
    return { field, message: "Must be under $100,000,000." };
  }
  return { message: msg || "Couldn't save the card." };
}

// ---------------------------------------------------------------- locations

/** PostgREST / Postgres "relation does not exist" — 029 not applied yet. */
export function isMissingTable(err: { code?: string | null } | null | undefined): boolean {
  return err?.code === "42P01" || err?.code === "PGRST205";
}

/**
 * The Location pick-list: spots from inventory_locations first (their
 * spelling wins), then distinct card and bulk-lot locations. Trimmed and
 * collapsed, blanks dropped, deduped ignoring case, sorted ignoring case.
 * A null list (table absent / query failed) counts as empty.
 */
export function locationOptions(
  tableNames: readonly (string | null | undefined)[] | null | undefined,
  cardLocations: readonly (string | null | undefined)[] | null | undefined,
  bulkLocations: readonly (string | null | undefined)[] | null | undefined,
): string[] {
  const seen = new Map<string, string>();
  for (const list of [tableNames, cardLocations, bulkLocations]) {
    for (const raw of list ?? []) {
      if (typeof raw !== "string") continue;
      const name = collapseSpaces(raw);
      if (name === "") continue;
      const key = name.toLowerCase();
      if (!seen.has(key)) seen.set(key, name);
    }
  }
  return [...seen.values()].sort((a, b) => {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
  });
}

/** The existing option matching `name` ignoring case, if any. */
export function findSpot(options: readonly string[], name: string): string | undefined {
  const key = collapseSpaces(name).toLowerCase();
  return options.find((o) => o.toLowerCase() === key);
}

// ------------------------------------------------------------------- chips

/** "needs cost": no acquisition cost, any status (sold cards too). */
export function needsCost(c: { acquisition_cost?: unknown }): boolean {
  return c.acquisition_cost == null;
}

/** "needs price": on hand with no est_value — the dashboard board's missing price. */
export function needsPrice(c: { status: string; est_value?: unknown }): boolean {
  return isOnHand(c) && c.est_value == null;
}

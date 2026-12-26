import type { SupabaseClient } from "@supabase/supabase-js";

// Comp history for buying-list targets: pure helpers (sorting, trend, chart
// scaling, formatting) plus one query that works both before and after
// schema/036. Imported by client components, so nothing server-only here —
// fetchCompsForTargets takes whatever Supabase client the caller already has
// (the cookie-bound server client, or the service-role admin client).
//
// 036 adds comps.max_buy_price and comps.source_url. Until it is applied,
// selecting them returns PostgREST 42703 ("column ... does not exist"); the
// fetch then retries with the base columns and reports extended: false, and
// the rows carry max_buy_price / source_url = null.

export type CompPoint = {
  id: number;
  buying_list_id: number;
  price: number;
  source: string | null;
  observed_on: string;
  notes: string | null;
  max_buy_price: number | null;
  source_url: string | null;
  created_at: string;
};

export const COMP_COLUMNS_EXTENDED =
  "id, buying_list_id, price, source, observed_on, notes, max_buy_price, source_url, created_at";
export const COMP_COLUMNS_BASE = "id, buying_list_id, price, source, observed_on, notes, created_at";

const MISSING_COLUMN_CODES = new Set(["42703", "PGRST204"]);
const MIGRATION_036_COLUMNS = /\b(max_buy_price|source_url|notion_page_id)\b/i;
const MISSING_PHRASE = /does not exist|could not find|schema cache/i;

/**
 * True when a PostgREST/Postgres error means "this column isn't there"
 * (036 not applied): code 42703 (undefined_column) or PGRST204 (column not in
 * schema cache). Without a code, falls back to the message naming one of the
 * 036 columns. A message that names the column but carries a DIFFERENT code
 * is not a missing column — e.g. 23514 on comps_max_buy_price_nonneg is a
 * CHECK violation and must not trigger a silent retry without the column.
 */
export function isMissingColumnError(
  err: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  if (!err) return false;
  const code = err.code ?? "";
  if (MISSING_COLUMN_CODES.has(code)) return true;
  const msg = err.message ?? "";
  if (!MIGRATION_036_COLUMNS.test(msg)) return false;
  return code === "" || MISSING_PHRASE.test(msg);
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

/** PostgREST returns numeric(10,2) as a string or number; normalize to numbers and fill 036 columns with null when absent. */
export function normalizeCompRow(raw: Record<string, unknown>): CompPoint {
  return {
    id: Number(raw.id),
    buying_list_id: Number(raw.buying_list_id),
    price: numOrNull(raw.price) ?? 0,
    source: strOrNull(raw.source),
    observed_on: String(raw.observed_on ?? ""),
    notes: strOrNull(raw.notes),
    max_buy_price: numOrNull(raw.max_buy_price),
    source_url: strOrNull(raw.source_url),
    created_at: String(raw.created_at ?? ""),
  };
}

function timeKey(s: string): number {
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function compareNewestFirst(a: CompPoint, b: CompPoint): number {
  if (a.observed_on !== b.observed_on) return a.observed_on < b.observed_on ? 1 : -1;
  const ta = timeKey(a.created_at);
  const tb = timeKey(b.created_at);
  if (ta !== tb) return tb - ta;
  return b.id - a.id;
}

/** observed_on desc, created_at desc, id desc. Returns a new array. */
export function sortNewestFirst(c: CompPoint[]): CompPoint[] {
  return [...c].sort(compareNewestFirst);
}

/** Exact reverse of sortNewestFirst (oldest first). Returns a new array. */
export function sortChronological(c: CompPoint[]): CompPoint[] {
  return sortNewestFirst(c).reverse();
}

/**
 * Every comp for the given buying_list ids, newest first. Never throws.
 * Tries the 036 columns first; on a missing-column error retries with the
 * base columns (extended: false). Any other error -> { comps: [], error }.
 */
export async function fetchCompsForTargets(
  supabase: Pick<SupabaseClient, "from">,
  ids: number[],
): Promise<{ comps: CompPoint[]; extended: boolean; error: string | null }> {
  const unique = [...new Set(ids.filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (unique.length === 0) return { comps: [], extended: true, error: null };

  const run = (cols: string) =>
    supabase
      .from("comps")
      .select(cols)
      .in("buying_list_id", unique)
      .order("observed_on", { ascending: false })
      .order("created_at", { ascending: false })
      .order("id", { ascending: false });

  try {
    let extended = true;
    let res = await run(COMP_COLUMNS_EXTENDED);
    if (res.error && isMissingColumnError(res.error)) {
      extended = false;
      res = await run(COMP_COLUMNS_BASE);
    }
    if (res.error) return { comps: [], extended, error: res.error.message || "comps query failed" };
    const rows = (res.data ?? []) as unknown as Record<string, unknown>[];
    return { comps: sortNewestFirst(rows.map(normalizeCompRow)), extended, error: null };
  } catch (e) {
    return { comps: [], extended: false, error: e instanceof Error ? e.message : "comps query failed" };
  }
}

/** buying_list_id -> that target's comps, each list newest first. */
export function groupCompsByTarget(c: CompPoint[]): Map<number, CompPoint[]> {
  const out = new Map<number, CompPoint[]>();
  for (const p of sortNewestFirst(c)) {
    const list = out.get(p.buying_list_id);
    if (list) list.push(p);
    else out.set(p.buying_list_id, [p]);
  }
  return out;
}

// ------------------------------------------------------------------- trend

export type TrendDirection = "up" | "down" | "flat" | "none";
export type Trend = {
  direction: TrendDirection;
  pct: number | null;
  count: number;
  first: CompPoint | null;
  latest: CompPoint | null;
};

/**
 * Latest comp vs the OLDEST comp, any input order. Fewer than two comps ->
 * "none" / pct null. If the oldest price is <= 0 there is no meaningful
 * percentage: pct is null and direction comes from the sign of the change.
 * pct is rounded to one decimal; a rounded 0.0 is "flat".
 */
export function computeTrend(c: CompPoint[]): Trend {
  const chron = sortChronological(c);
  const count = chron.length;
  const first = chron[0] ?? null;
  const latest = chron[count - 1] ?? null;
  if (count < 2 || !first || !latest) return { direction: "none", pct: null, count, first, latest };

  const diff = latest.price - first.price;
  if (!(first.price > 0)) {
    const direction: TrendDirection = diff > 0 ? "up" : diff < 0 ? "down" : "flat";
    return { direction, pct: null, count, first, latest };
  }
  let pct = Math.round((diff / first.price) * 1000) / 10;
  if (pct === 0) pct = 0; // normalize -0
  const direction: TrendDirection = pct > 0 ? "up" : pct < 0 ? "down" : "flat";
  return { direction, pct, count, first, latest };
}

/** "▲ +9.1%", "▼ -5.1%", "— 0%"; one comp -> "1 comp"; none -> "—". */
export function formatDelta(t: Trend): { text: string; tone: "pos" | "neg" | "muted" } {
  if (t.count === 0) return { text: "—", tone: "muted" };
  if (t.count === 1) return { text: "1 comp", tone: "muted" };
  if (t.direction === "up") return { text: t.pct === null ? "▲" : `▲ +${t.pct.toFixed(1)}%`, tone: "pos" };
  if (t.direction === "down") return { text: t.pct === null ? "▼" : `▼ ${t.pct.toFixed(1)}%`, tone: "neg" };
  return { text: "— 0%", tone: "muted" };
}

export const TREND_COLORS: { up: "#5ce0a1"; down: "#ff6b78"; flat: string; none: string } = {
  up: "#5ce0a1",
  down: "#ff6b78",
  flat: "var(--color-ink-muted)",
  none: "var(--color-ink-muted)",
};

export function trendColor(d: TrendDirection): string {
  return TREND_COLORS[d] ?? TREND_COLORS.none;
}

// ------------------------------------------------------------------- chart

export function toCents(price: number): number {
  return Math.round(price * 100);
}

/** Chronological integer cents, for <Spark>. */
export function sparkCents(c: CompPoint[]): number[] {
  return sortChronological(c).map((p) => toCents(p.price));
}

function niceStep(span: number): number {
  if (span >= 1000) return 100;
  if (span >= 100) return 10;
  if (span >= 20) return 5;
  return 1;
}

/**
 * Y domain covering every price AND the max all-in line. Pads ~10% of the
 * range each side (flat data: 10% of the value; all zeros: $1), floors the
 * bottom at $0 unless a value is negative (a flip max_all_in can be), then rounds outward to a whole-dollar step ($1 under a $20
 * span, $5 under $100, $10 under $1000, $100 above). No data -> [0, 10].
 */
export function chartDomain(prices: number[], maxAllIn: number | null): [number, number] {
  const vals = prices.filter(Number.isFinite);
  if (maxAllIn !== null && Number.isFinite(maxAllIn)) vals.push(maxAllIn);
  if (vals.length === 0) return [0, 10];

  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const range = max - min;
  const pad = range > 0 ? range * 0.1 : max !== 0 ? Math.abs(max) * 0.1 : 1;
  const floor = min < 0 ? -Infinity : 0;
  const lo = Math.max(floor, min - pad);
  const hi = max + pad;
  const step = niceStep(hi - lo);
  const nlo = Math.max(floor, Math.floor(lo / step) * step);
  let nhi = Math.ceil(hi / step) * step;
  if (nhi <= nlo) nhi = nlo + step;
  return [nlo, nhi];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-09-20" -> "Sep 20". Parsed by hand: no Date, so no timezone shift. Unparseable input is returned as-is. */
export function formatAxisDate(isoDay: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDay ?? "");
  if (!m) return isoDay;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return isoDay;
  return `${MONTHS[month - 1]} ${day}`;
}

function trimDecimal(n: number): string {
  return n.toFixed(1).replace(/\.0$/, "");
}

/**
 * Compact axis label, whole dollars: 200 -> "$200", 999 -> "$999",
 * 1000 -> "$1k", 1250 -> "$1.3k", 12000 -> "$12k", 1_500_000 -> "$1.5M".
 * Negative values get a leading "-".
 */
export function formatAxisUsd(n: number): string {
  if (!Number.isFinite(n)) return "$0";
  const sign = n < 0 ? "-" : "";
  const a = Math.abs(n);
  if (a >= 999_950) return `${sign}$${trimDecimal(a / 1_000_000)}M`;
  const whole = Math.round(a);
  if (whole >= 1000) return `${sign}$${trimDecimal(a / 1000)}k`;
  return whole === 0 ? "$0" : `${sign}$${whole}`;
}

/**
 * Comp price vs the max all-in ceiling, rounded to whole dollars:
 * (395, 238) -> "+$157 over max"; (226, 238) -> "-$12 under max"; equal
 * after rounding -> "at max". null ceiling -> null.
 */
export function gapVsMax(price: number, maxAllIn: number | null): { text: string; over: boolean } | null {
  if (maxAllIn === null || !Number.isFinite(maxAllIn) || !Number.isFinite(price)) return null;
  const diff = Math.round(price - maxAllIn);
  if (diff === 0) return { text: "at max", over: false };
  const amt = Math.abs(diff).toLocaleString("en-US");
  return diff > 0 ? { text: `+$${amt} over max`, over: true } : { text: `-$${amt} under max`, over: false };
}

/** The URL if it is http:// or https:// (any case), else null. Keeps javascript: etc. out of hrefs. */
export function safeHttpUrl(u: string | null | undefined): string | null {
  if (typeof u !== "string") return null;
  const s = u.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname) return null;
  } catch {
    return null;
  }
  return s;
}

/** Today's date (YYYY-MM-DD) in America/Los_Angeles. */
export function todayInLA(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

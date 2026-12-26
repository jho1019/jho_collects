import type { SupabaseClient } from "@supabase/supabase-js";
import { ApiError } from "@/lib/ebay-api/errors";
import {
  COMP_COLUMNS_BASE,
  COMP_COLUMNS_EXTENDED,
  fetchCompsForTargets,
  isMissingColumnError,
  normalizeCompRow,
  safeHttpUrl,
  todayInLA,
  type CompPoint,
} from "./comp-history";

// Logic behind /api/buying/comps (machine API, x-api-key). The route file is
// a thin wrapper; everything here takes an injected Supabase client so tests
// can pass a fake.
//
// Runs with the service-role client, so there is no auth.uid(): it reads the
// buying_list and comps TABLES directly (never the buying_targets view, which
// filters on auth.uid() and would return nothing), and writes comps with the
// target's own user_id.
//
// Works before and after schema/036. Pre-036, notion_page_id lookups and any
// non-null max_buy_price / source_url are refused with 409 migration_required;
// everything else runs on the base columns.

export type CompsDb = Pick<SupabaseClient, "from">;

export type TargetRef = { buying_list_id: number } | { notion_page_id: string };

export type TargetSummary = {
  id: number;
  title: string;
  purpose: string | null;
  status: string | null;
  max_price: number | null;
  set_name: string | null;
  card_number: string | null;
  notion_page_id: string | null;
};

export type CompPostInput = {
  target: TargetRef;
  comp_price: number;
  observed_on: string;
  source: string;
  /** undefined = not sent (left alone on update); null = clear. */
  max_buy_price?: number | null;
  source_url?: string | null;
  notes?: string | null;
};

export type CompPostResult = {
  status: 200 | 201;
  body: { action: "inserted" | "updated"; comp: CompPoint; target_id: number };
};

export const MAX_PRICE = 100_000_000;
export const NOTES_MAX = 2000;
export const SOURCE_MAX = 100;
export const URL_MAX = 2000;
export const NOTION_ID_MAX = 200;
export const DEFAULT_SOURCE = "pricecharting";
/**
 * Import sources: one comp per (item, source, day), updated in place on a
 * re-run. Must match the predicate of 036's comps_item_source_day_uniq
 * (`where source = 'pricecharting'`). Every other source is append-only.
 */
export const IMPORT_SOURCES: ReadonlySet<string> = new Set(["pricecharting"]);

const TARGET_COLUMNS_BASE = "id, user_id, title, purpose, status, max_price, set_name, card_number";
const TARGET_COLUMNS_EXTENDED = `${TARGET_COLUMNS_BASE}, notion_page_id`;

type PgError = { code?: string | null; message?: string | null } | null;

function bad(message: string, field?: string): never {
  throw new ApiError(400, "invalid_body", message, field ? { field } : undefined);
}

function migrationRequired(what: string): never {
  throw new ApiError(
    409,
    "migration_required",
    `${what} needs schema/036_buying_comp_history.sql, which is not applied to this database yet`,
  );
}

/** DB failure: log code + message server-side, return nothing specific. */
function dbError(context: string, err: PgError): never {
  console.error(`[buying-comps] ${context}:`, err?.code ?? "", err?.message ?? "");
  throw new ApiError(500, "db_error", `database error (${context})`);
}

const roundCents = (n: number) => Math.round(n * 100) / 100;

function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function parseBuyingListId(v: unknown, field = "buying_list_id"): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) bad(`${field} must be a positive integer`, field);
  return v;
}

function parseNotionPageId(v: unknown): string {
  if (typeof v !== "string") bad("notion_page_id must be a string", "notion_page_id");
  const s = v.trim();
  if (s === "") bad("notion_page_id must not be empty", "notion_page_id");
  if (s.length > NOTION_ID_MAX) bad(`notion_page_id is longer than ${NOTION_ID_MAX} characters`, "notion_page_id");
  return s;
}

function parseTargetRef(hasId: boolean, rawId: unknown, hasNotion: boolean, rawNotion: unknown): TargetRef {
  if (hasId === hasNotion) bad("send exactly one of buying_list_id or notion_page_id");
  return hasId ? { buying_list_id: parseBuyingListId(rawId) } : { notion_page_id: parseNotionPageId(rawNotion) };
}

const present = (v: unknown) => v !== undefined && v !== null;

/** GET query: exactly one of ?buying_list_id=<positive int> or ?notion_page_id=<string>. */
export function parseCompQuery(sp: URLSearchParams): TargetRef {
  const id = sp.get("buying_list_id");
  const notion = sp.get("notion_page_id");
  const hasId = id !== null && id.trim() !== "";
  const hasNotion = notion !== null && notion.trim() !== "";
  if (hasId === hasNotion) throw new ApiError(400, "invalid_param", "send exactly one of buying_list_id or notion_page_id");
  if (hasId) {
    const n = /^\d+$/.test(id!.trim()) ? Number(id!.trim()) : NaN;
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new ApiError(400, "invalid_param", "buying_list_id must be a positive integer");
    }
    return { buying_list_id: n };
  }
  const s = notion!.trim();
  if (s.length > NOTION_ID_MAX) throw new ApiError(400, "invalid_param", `notion_page_id is longer than ${NOTION_ID_MAX} characters`);
  return { notion_page_id: s };
}

/**
 * Validates a POST body. Throws ApiError(400, "invalid_body") on anything
 * wrong. Types are strict: a numeric string is NOT accepted as a number.
 * Unknown keys are ignored.
 */
export function parseCompPost(body: Record<string, unknown>, now: Date = new Date()): CompPostInput {
  const target = parseTargetRef(
    present(body.buying_list_id), body.buying_list_id,
    present(body.notion_page_id), body.notion_page_id,
  );

  const p = body.comp_price;
  if (typeof p !== "number" || !Number.isFinite(p)) bad("comp_price must be a number", "comp_price");
  // Checked after rounding: 99_999_999.996 rounds to 100000000.00, which
  // overflows numeric(10,2) and would otherwise surface as a 500.
  const comp_price = roundCents(p);
  if (comp_price <= 0 || comp_price >= MAX_PRICE) bad(`comp_price must be above 0 and below ${MAX_PRICE}`, "comp_price");

  let observed_on: string;
  if (!present(body.observed_on)) observed_on = todayInLA(now);
  else if (typeof body.observed_on !== "string" || !isRealDate(body.observed_on)) {
    bad("observed_on must be a real calendar date, YYYY-MM-DD", "observed_on");
  } else observed_on = body.observed_on;

  let source = DEFAULT_SOURCE;
  if (present(body.source)) {
    if (typeof body.source !== "string") bad("source must be a string", "source");
    const s = body.source.trim();
    if (s.length > SOURCE_MAX) bad(`source is longer than ${SOURCE_MAX} characters`, "source");
    if (s !== "") source = s;
  }

  const out: CompPostInput = { target, comp_price, observed_on, source };

  if (body.max_buy_price !== undefined) {
    const m = body.max_buy_price;
    if (m === null) out.max_buy_price = null;
    else {
      if (typeof m !== "number" || !Number.isFinite(m)) bad("max_buy_price must be a number or null", "max_buy_price");
      const rounded = roundCents(m);
      if (m < 0 || rounded >= MAX_PRICE) bad(`max_buy_price must be >= 0 and below ${MAX_PRICE}`, "max_buy_price");
      out.max_buy_price = rounded;
    }
  }

  if (body.source_url !== undefined) {
    const u = body.source_url;
    if (u === null) out.source_url = null;
    else {
      if (typeof u !== "string") bad("source_url must be a string or null", "source_url");
      const s = u.trim();
      if (s === "") out.source_url = null;
      else {
        if (s.length > URL_MAX) bad(`source_url is longer than ${URL_MAX} characters`, "source_url");
        const safe = safeHttpUrl(s);
        if (!safe) bad("source_url must be an http:// or https:// URL", "source_url");
        out.source_url = safe;
      }
    }
  }

  if (body.notes !== undefined) {
    const n = body.notes;
    if (n === null) out.notes = null;
    else {
      if (typeof n !== "string") bad("notes must be a string or null", "notes");
      const s = n.trim();
      if (s.length > NOTES_MAX) bad(`notes is longer than ${NOTES_MAX} characters`, "notes");
      out.notes = s === "" ? null : s;
    }
  }

  return out;
}

// ------------------------------------------------------------------ target

type TargetRow = TargetSummary & { user_id: string };

function toSummary(raw: Record<string, unknown>): TargetRow {
  const maxPrice = raw.max_price === null || raw.max_price === undefined ? null : Number(raw.max_price);
  return {
    id: Number(raw.id),
    user_id: String(raw.user_id),
    title: String(raw.title ?? ""),
    purpose: (raw.purpose as string | null) ?? null,
    status: (raw.status as string | null) ?? null,
    max_price: maxPrice !== null && Number.isFinite(maxPrice) ? maxPrice : null,
    set_name: (raw.set_name as string | null) ?? null,
    card_number: (raw.card_number as string | null) ?? null,
    notion_page_id: (raw.notion_page_id as string | null) ?? null,
  };
}

/** Looks the target up in the buying_list TABLE. 404 if absent; 409 for a notion_page_id lookup before 036. */
export async function resolveTarget(db: CompsDb, ref: TargetRef): Promise<TargetRow> {
  const query = (cols: string) => {
    const q = db.from("buying_list").select(cols);
    return ("buying_list_id" in ref ? q.eq("id", ref.buying_list_id) : q.eq("notion_page_id", ref.notion_page_id))
      .order("id", { ascending: true })
      .limit(1);
  };

  let res = await query(TARGET_COLUMNS_EXTENDED);
  if (res.error && isMissingColumnError(res.error)) {
    if ("notion_page_id" in ref) migrationRequired("Looking up a target by notion_page_id");
    res = await query(TARGET_COLUMNS_BASE);
  }
  if (res.error) dbError("target lookup", res.error);
  const row = ((res.data ?? []) as unknown as Record<string, unknown>[])[0];
  if (!row) {
    const what = "buying_list_id" in ref ? `buying_list_id ${ref.buying_list_id}` : `notion_page_id ${ref.notion_page_id}`;
    throw new ApiError(404, "not_found", `no buying list item with ${what}`);
  }
  return toSummary(row);
}

function publicTarget(t: TargetRow): TargetSummary {
  const { user_id: _omit, ...rest } = t;
  void _omit;
  return rest;
}

// --------------------------------------------------------------------- GET

export async function handleGet(
  db: CompsDb,
  ref: TargetRef,
): Promise<{ target: TargetSummary; comps: CompPoint[] }> {
  const target = await resolveTarget(db, ref);
  const res = await fetchCompsForTargets(db, [target.id]);
  if (res.error) dbError("comps lookup", { message: res.error });
  return { target: publicTarget(target), comps: res.comps };
}

// -------------------------------------------------------------------- POST

/** True when comps has the 036 columns. A one-row probe; never writes. */
export async function compsHasExtendedColumns(db: CompsDb): Promise<boolean> {
  const res = await db.from("comps").select("id, max_buy_price, source_url").limit(1);
  if (!res.error) return true;
  if (isMissingColumnError(res.error)) return false;
  dbError("comps column probe", res.error);
}

export async function handlePost(db: CompsDb, input: CompPostInput): Promise<CompPostResult> {
  const target = await resolveTarget(db, input.target);

  const extended = await compsHasExtendedColumns(db);
  if (!extended && (present(input.max_buy_price) || present(input.source_url))) {
    migrationRequired("Saving max_buy_price or source_url");
  }
  const cols = extended ? COMP_COLUMNS_EXTENDED : COMP_COLUMNS_BASE;

  // Fields written on both insert and update. undefined = leave alone.
  const patch: Record<string, unknown> = { price: input.comp_price };
  if (input.notes !== undefined) patch.notes = input.notes;
  if (extended) {
    if (input.max_buy_price !== undefined) patch.max_buy_price = input.max_buy_price;
    if (input.source_url !== undefined) patch.source_url = input.source_url;
  }
  const row = {
    user_id: target.user_id,
    buying_list_id: target.id,
    source: input.source,
    observed_on: input.observed_on,
    ...patch,
  };

  const insert = () => db.from("comps").insert(row).select(cols).single();
  const done = (action: "inserted" | "updated", data: unknown): CompPostResult => ({
    status: action === "inserted" ? 201 : 200,
    body: { action, comp: normalizeCompRow(data as Record<string, unknown>), target_id: target.id },
  });

  // Non-import sources ('manual', 'ebay sold', ...) are append-only
  // observations: always a new row, several per item per day allowed.
  if (!IMPORT_SOURCES.has(input.source)) {
    const res = await insert();
    if (res.error || !res.data) dbError("comp insert", res.error);
    return done("inserted", res.data);
  }

  // Import sources: one row per (item, source, day) — update it by id if it
  // exists, else insert. Select-then-write, never .upsert(): the 036 unique
  // index is partial (source = 'pricecharting'), and every UPDATE stays bound
  // to one id. Pre-036 there is no index, so this select-then-write is the
  // only guard.
  const findExisting = async (): Promise<number | null> => {
    const res = await db
      .from("comps")
      .select("id")
      .eq("buying_list_id", target.id)
      .eq("source", input.source)
      .eq("observed_on", input.observed_on)
      .order("id", { ascending: true })
      .limit(1);
    if (res.error) dbError("existing comp lookup", res.error);
    const hit = ((res.data ?? []) as unknown as { id: unknown }[])[0];
    return hit ? Number(hit.id) : null;
  };
  const update = async (id: number) => {
    const res = await db
      .from("comps")
      .update(patch)
      .eq("id", id)
      .eq("buying_list_id", target.id)
      .select(cols)
      .single();
    if (res.error || !res.data) dbError("comp update", res.error);
    return done("updated", res.data);
  };

  const existing = await findExisting();
  if (existing !== null) return update(existing);

  const ins = await insert();
  if (!ins.error && ins.data) return done("inserted", ins.data);
  if (ins.error?.code === "23505") {
    // Lost a race with a concurrent writer for the same (item, source, day).
    const again = await findExisting();
    if (again !== null) return update(again);
    throw new ApiError(409, "conflict", "a comp for this item, source and day was written concurrently; retry");
  }
  dbError("comp insert", ins.error);
}

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EbayEnvironment, Env } from "../config";
import { CARD_LISTING_COLUMNS, PRIMARY_IMAGE_COLUMNS, type CardForListing, type PrimaryImageRow } from "../card-listing/builder";
import { ApiError } from "../errors";
import { money2 } from "../money";
import { resolveOwnerUserId } from "../store";
import { OPEN_STATUSES, type ActionInsert, type ActionsRepo, type InsertOutcome } from "./propose";

// listing_actions over Supabase (service role). INSERTs proposals and reads.
// There is deliberately no method that UPDATEs listing_actions: approval is a
// connector UPDATE made from Bowser Jr.'s chat, and execution (phase 2) goes
// through the executor-only claim / finish SQL functions. The schema/030
// triggers constrain this path like any other.

function dbError(op: string, err: { message?: string } | null): ApiError {
  console.error(`[ebay-api] listing actions ${op} failed:`, err?.message);
  return new ApiError(500, "database_error", `database error during ${op}`);
}

const IN_CHUNK = 100;
function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += IN_CHUNK) out.push(xs.slice(i, i + IN_CHUNK));
  return out;
}

export const ACTION_STATUSES = ["proposed", "approved", "rejected", "cancelled", "executing", "succeeded", "failed", "blocked"] as const;
export const ACTION_KINDS = ["end", "reprice", "relist", "create", "publish"] as const;

const ACTION_COLS =
  "id, environment, action, listing_id, offer_id, sku, card_id, params, reason, proposed_by, batch_id, status, preview, approved_by, approval_ref, approved_at, decided_note, decided_at, executed_at, attempts, http_status, result, error, created_at, updated_at";

/** Postgres error -> outcome. Codes only; the message is ours or Postgres' constraint text. */
function classify(err: { code?: string; message?: string }): InsertOutcome {
  if (err.code === "23505") return { ok: false, kind: "duplicate", message: "an open action already exists for this target" };
  if (err.code === "23514" && /personal collection/i.test(err.message ?? "")) {
    return { ok: false, kind: "blocked_by_pc", message: (err.message ?? "personal collection").slice(0, 300) };
  }
  if (err.code === "23514" || err.code === "23502" || err.code === "22P02") {
    return { ok: false, kind: "invalid", message: (err.message ?? "rejected by a database check").slice(0, 300) };
  }
  throw dbError("insert listing action", err);
}

export function supabaseActionsRepo(db: SupabaseClient, env: Env = process.env): ActionsRepo {
  async function byCols<T>(table: string, cols: string, environment: EbayEnvironment,
    q: Record<string, string[]>): Promise<T[]> {
    const out: T[] = [];
    for (const [col, vals] of Object.entries(q)) {
      for (const part of chunks(vals)) {
        const { data, error } = await db.from(table).select(cols).eq("environment", environment).in(col, part);
        if (error) throw dbError(`read ${table}`, error);
        out.push(...((data ?? []) as T[]));
      }
    }
    return out;
  }

  return {
    ownerUserId: () => resolveOwnerUserId(db, env),

    async mirror(environment, q) {
      const rows = await byCols<Record<string, unknown>>("ebay_listings",
        "id, listing_id, offer_id, sku, card_id, title, price, currency, source, status, watch_count, last_seen_at",
        environment, { listing_id: q.listingIds, offer_id: q.offerIds, sku: q.skus });
      const seen = new Map<unknown, Record<string, unknown>>();
      for (const r of rows) seen.set(r.id, r);
      return [...seen.values()].map((r) => ({
        listing_id: (r.listing_id as string | null) ?? null, offer_id: (r.offer_id as string | null) ?? null,
        sku: (r.sku as string | null) ?? null, card_id: (r.card_id as number | null) ?? null,
        title: (r.title as string | null) ?? null, price: money2(r.price as number | null),
        currency: (r.currency as string | null) ?? null, source: (r.source as string | null) ?? null,
        status: r.status as string, watch_count: (r.watch_count as number | null) ?? null,
        last_seen_at: (r.last_seen_at as string | null) ?? null,
      }));
    },

    async cards(owner, q) {
      const out = new Map<number, { id: number; sku: string | null; title: string; category: string; status: string }>();
      for (const [col, vals] of [["id", q.ids], ["sku", q.skus]] as const) {
        for (const part of chunks<string | number>([...vals])) {
          const { data, error } = await db.from("cards").select("id, sku, title, category, status").eq("user_id", owner).in(col, part);
          if (error) throw dbError("read cards", error);
          for (const c of (data ?? []) as { id: number; sku: string | null; title: string; category: string; status: string }[]) out.set(c.id, c);
        }
      }
      return [...out.values()];
    },

    async openActions(environment, q) {
      type Open = { id: number; action: string; listing_id: string | null; offer_id: string | null; sku: string | null; card_id: number | null };
      const out = new Map<number, Open>();
      const cols = [["listing_id", q.listingIds], ["offer_id", q.offerIds], ["sku", q.skus], ["card_id", q.cardIds ?? []]] as const;
      for (const [col, vals] of cols) {
        for (const part of chunks<string | number>([...vals])) {
          const { data, error } = await db.from("listing_actions").select("id, action, listing_id, offer_id, sku, card_id")
            .eq("environment", environment).in("status", [...OPEN_STATUSES]).in(col, part);
          if (error) throw dbError("read open actions", error);
          for (const a of (data ?? []) as Open[]) out.set(a.id, a);
        }
      }
      return [...out.values()];
    },

    async listingData(owner, cardIds) {
      const warnings: string[] = [];
      if (!cardIds.length) return { cards: [], images: [], warnings };
      const { data, error } = await db.from("cards").select(CARD_LISTING_COLUMNS).eq("user_id", owner).in("id", cardIds);
      if (error) throw dbError("read cards for listing", error);
      const img = await db.from("card_primary_images").select(PRIMARY_IMAGE_COLUMNS).eq("user_id", owner).in("card_id", cardIds);
      if (img.error) {
        // Before schema/033 is applied the view does not exist: preview with 0 photos.
        console.error("[ebay-api] card_primary_images read failed:", img.error.message);
        warnings.push("card photos could not be read (is schema/033 card_images applied?); photo count shown as 0");
      }
      return {
        cards: (data ?? []) as unknown as CardForListing[],
        images: img.error ? [] : ((img.data ?? []) as unknown as PrimaryImageRow[]),
        warnings,
      };
    },

    async config(environment) {
      const { data, error } = await db.from("ebay_config").select("key, value").eq("environment", environment);
      if (error) throw dbError("read ebay_config", error);
      return Object.fromEntries(((data ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    },

    // One bulk INSERT. If any row is refused (a race on the open-action
    // index, a DB-side PC hit), fall back to one INSERT per row so each item
    // gets its own outcome.
    async insert(rows: ActionInsert[]) {
      const { data, error } = await db.from("listing_actions").insert(rows).select("id, action, listing_id, offer_id, sku, card_id");
      if (!error) {
        type Key = { action: string; listing_id: string | null; offer_id: string | null; sku: string | null; card_id: number | null };
        const key = (d: Key) => `${d.action}|${d.listing_id ?? d.offer_id ?? d.sku ?? `card:${d.card_id}`}`;
        const ids = new Map(((data ?? []) as (Key & { id: number })[]).map((d) => [key(d), d.id]));
        return rows.map((r): InsertOutcome => {
          const id = ids.get(key(r));
          return id !== undefined ? { ok: true, id } : { ok: false, kind: "invalid", message: "insert returned no id" };
        });
      }
      const out: InsertOutcome[] = [];
      for (const r of rows) {
        const one = await db.from("listing_actions").insert(r).select("id").single();
        out.push(one.error ? classify(one.error) : { ok: true, id: (one.data as { id: number }).id });
      }
      return out;
    },
  };
}

// ------------------------------------------------------------------ reads

export interface ActionsQuery {
  status: (typeof ACTION_STATUSES)[number] | null;
  action: (typeof ACTION_KINDS)[number] | null;
  batchId: string | null;
  limit: number;
  offset: number;
}

export async function listActions(db: SupabaseClient, environment: EbayEnvironment, q: ActionsQuery) {
  let b = db.from("listing_actions").select(ACTION_COLS, { count: "exact" })
    .eq("environment", environment).order("id", { ascending: false }).range(q.offset, q.offset + q.limit - 1);
  if (q.status) b = b.eq("status", q.status);
  if (q.action) b = b.eq("action", q.action);
  if (q.batchId) b = b.eq("batch_id", q.batchId);
  const { data, error, count } = await b;
  if (error) throw dbError("read listing actions", error);
  return { environment, total: count ?? (data ?? []).length, limit: q.limit, offset: q.offset, actions: data ?? [] };
}

export async function listBatches(db: SupabaseClient, environment: EbayEnvironment, q: { batchId: string | null; limit: number }) {
  let b = db.from("listing_action_batches").select("*").eq("environment", environment)
    .order("last_at", { ascending: false }).limit(q.limit);
  if (q.batchId) b = b.eq("batch_id", q.batchId);
  const { data, error } = await b;
  if (error) throw dbError("read listing action batches", error);
  return { environment, batches: data ?? [] };
}

import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { EbayEnvironment, Env } from "../config";
import { ApiError } from "../errors";
import { money2 } from "../money";
import { resolveOwnerUserId } from "../store";
import type { ListingSyncRepo } from "./run";
import type { MirrorRow, MirrorWrite, OwnerCard } from "./types";

// ListingSyncRepo over Supabase (service role). Reads ebay_listings and the
// owner's cards; WRITES ONLY ebay_listings. Every UPDATE is bounded by
// environment plus an id list. Errors are logged by message and surfaced as
// a generic database_error, never echoed.

function dbError(op: string, err: { message?: string } | null): ApiError {
  console.error(`[ebay-api] listing sync ${op} failed:`, err?.message);
  return new ApiError(500, "database_error", `database error during listing sync ${op}`);
}

const IN_CHUNK = 100;
const WRITE_CHUNK = 200;
const PAGE = 1000;

function chunks<T>(xs: T[], n = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

export const MIRROR_COLS =
  "id, listing_id, offer_id, sku, card_id, title, price, currency, quantity_available, watch_count, listed_at, url, source, status, last_seen_at, created_at, updated_at";

type Raw = Omit<MirrorRow, "price"> & { price: number | string | null };

export function supabaseListingSyncRepo(db: SupabaseClient, env: Env = process.env): ListingSyncRepo {
  const owner = () => resolveOwnerUserId(db, env);
  const row = (environment: EbayEnvironment, w: MirrorWrite, seenAt: Date) => ({
    environment, ...w, last_seen_at: seenAt.toISOString(), updated_at: new Date().toISOString(),
  });

  return {
    async getMirror(environment) {
      const out: MirrorRow[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await db.from("ebay_listings").select(MIRROR_COLS)
          .eq("environment", environment).order("id", { ascending: true }).range(from, from + PAGE - 1);
        if (error) throw dbError("read mirror", error);
        const rows = (data ?? []) as Raw[];
        out.push(...rows.map((r) => ({ ...r, price: money2(r.price) })));
        if (rows.length < PAGE) break;
      }
      return out;
    },

    async getOwnerCards(q) {
      const user = await owner();
      const out = new Map<number, OwnerCard>();
      for (const [col, vals] of [["sku", q.skus], ["id", q.ids]] as const) {
        for (const part of chunks<string | number>([...vals])) {
          const { data, error } = await db.from("cards").select("id, sku, title, category, status")
            .eq("user_id", user).in(col, part);
          if (error) throw dbError("read owner cards", error);
          for (const c of (data ?? []) as OwnerCard[]) out.set(c.id, c);
        }
      }
      return [...out.values()];
    },

    async upsertByListing(environment, rows, seenAt) {
      for (const part of chunks(rows, WRITE_CHUNK)) {
        const { error } = await db.from("ebay_listings")
          .upsert(part.map((w) => row(environment, w, seenAt)), { onConflict: "environment,listing_id" });
        if (error) throw dbError("upsert listings", error);
      }
    },

    async updateById(environment, id, w, seenAt) {
      const { error } = await db.from("ebay_listings").update(row(environment, w, seenAt))
        .eq("environment", environment).eq("id", id);
      if (error) throw dbError("relink listing", error);
    },

    async touchSeen(environment, ids, seenAt) {
      for (const part of chunks(ids)) {
        const { error } = await db.from("ebay_listings").update({ last_seen_at: seenAt.toISOString() })
          .eq("environment", environment).in("id", part);
        if (error) throw dbError("touch last_seen_at", error);
      }
    },

    async markEnded(environment, ids) {
      let n = 0;
      for (const part of chunks(ids)) {
        const { data, error } = await db.from("ebay_listings").update({ status: "ended", updated_at: new Date().toISOString() })
          .eq("environment", environment).eq("status", "published").in("id", part).select("id");
        if (error) throw dbError("mark ended", error);
        n += (data ?? []).length;
      }
      return n;
    },
  };
}

// ------------------------------------------------------------------ read side
// GET /api/ebay/listings/synced: the mirror, left-joined (in code) to the
// linked card and any OPEN listing action. Read only.

export interface SyncedQuery {
  status: "published" | "ended" | "unpublished" | "all";
  limit: number;
  offset: number;
}

export async function readSyncedListings(db: SupabaseClient, environment: EbayEnvironment, q: SyncedQuery, env: Env = process.env) {
  let query = db.from("ebay_listings").select(MIRROR_COLS, { count: "exact" })
    .eq("environment", environment).order("id", { ascending: true }).range(q.offset, q.offset + q.limit - 1);
  if (q.status !== "all") query = query.eq("status", q.status);
  const { data, error, count } = await query;
  if (error) throw dbError("read synced listings", error);
  const rows = (data ?? []) as (Raw & { last_seen_at: string | null })[];

  const cardIds = [...new Set(rows.map((r) => r.card_id).filter((x): x is number => x !== null))];
  const cards = new Map<number, OwnerCard>();
  if (cardIds.length) {
    const user = await resolveOwnerUserId(db, env);
    for (const part of chunks(cardIds)) {
      const { data: cs, error: e2 } = await db.from("cards").select("id, sku, title, category, status")
        .eq("user_id", user).in("id", part);
      if (e2) throw dbError("read linked cards", e2);
      for (const c of (cs ?? []) as OwnerCard[]) cards.set(c.id, c);
    }
  }

  const listingIds = rows.map((r) => r.listing_id).filter((x): x is string => !!x);
  const open = new Map<string, { id: number; action: string; status: string; batch_id: string }>();
  for (const part of chunks(listingIds)) {
    const { data: acts, error: e3 } = await db.from("listing_actions").select("id, action, status, batch_id, listing_id")
      .eq("environment", environment).in("status", ["proposed", "approved", "executing"]).in("listing_id", part);
    if (e3) throw dbError("read open actions", e3);
    for (const a of (acts ?? []) as { id: number; action: string; status: string; batch_id: string; listing_id: string }[]) {
      if (!open.has(a.listing_id)) open.set(a.listing_id, { id: a.id, action: a.action, status: a.status, batch_id: a.batch_id });
    }
  }

  return {
    environment,
    status: q.status,
    total: count ?? rows.length,
    limit: q.limit,
    offset: q.offset,
    listings: rows.map((r) => {
      const c = r.card_id !== null ? cards.get(r.card_id) : undefined;
      return {
        ...r,
        price: money2(r.price),
        card: c ? { id: c.id, title: c.title, category: c.category, status: c.status } : null,
        open_action: r.listing_id ? open.get(r.listing_id) ?? null : null,
      };
    }),
  };
}

import { randomUUID } from "node:crypto";
import type { EbayEnvironment } from "../config";
import { ApiError } from "../errors";
import { parsePrice } from "../money";
import { assertSku } from "../offers";
import { parseReason } from "../price";

// Propose listing actions (schema/030 listing_actions). This module NEVER
// talks to eBay: it holds no HTTP client and no token. It validates the
// request, resolves each target against the local mirror (ebay_listings) and
// the owner's cards, builds a preview of what the phase-2 executor WOULD do,
// and inserts rows as 'proposed'. Approval happens in Bowser Jr.'s chat and is
// recorded by a connector UPDATE; execution is phase 2. Neither is here.

export const PROPOSE_MAX = 200;
/** Phase 1 accepts end and reprice. relist / create wait for phase 4 (fulfillment policy). */
export const PROPOSABLE_ACTIONS = ["end", "reprice"] as const;
export type ProposableAction = (typeof PROPOSABLE_ACTIONS)[number];
/** Trading EndItems EndingReason values. */
export const ENDING_REASONS = ["NotAvailable", "Incorrect", "LostOrBroken", "OtherListingError", "SellToHighBidder", "Sold"] as const;
export const OPEN_STATUSES = ["proposed", "approved", "executing"] as const;

const ITEM_KEYS = new Set(["action", "listing_id", "offer_id", "sku", "reason", "params", "card_id"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^\d{1,20}$/;

export interface MirrorRef {
  listing_id: string | null;
  offer_id: string | null;
  sku: string | null;
  card_id: number | null;
  title: string | null;
  price: string | null;
  currency: string | null;
  source: string | null;
  status: string;
  watch_count: number | null;
  last_seen_at: string | null;
}

export interface CardRef {
  id: number;
  sku: string | null;
  title: string;
  category: string;
  status: string;
}

export interface ActionInsert {
  user_id: string;
  environment: EbayEnvironment;
  action: ProposableAction;
  listing_id: string | null;
  offer_id: string | null;
  sku: string | null;
  card_id: number | null;
  params: Record<string, unknown>;
  reason: string;
  proposed_by: string;
  batch_id: string;
  status: "proposed";
  preview: Preview;
}

export type InsertOutcome =
  | { ok: true; id: number }
  | { ok: false; kind: "duplicate" | "blocked_by_pc" | "invalid"; message: string };

export interface ActionsRepo {
  ownerUserId(): Promise<string>;
  /** Mirror rows matching any of these ids in this environment. */
  mirror(env: EbayEnvironment, q: { listingIds: string[]; offerIds: string[]; skus: string[] }): Promise<MirrorRef[]>;
  /** The owner's cards by id or SKU (pc included). */
  cards(owner: string, q: { ids: number[]; skus: string[] }): Promise<CardRef[]>;
  /** OPEN actions (proposed/approved/executing) for these targets. */
  openActions(env: EbayEnvironment, q: { listingIds: string[]; offerIds: string[]; skus: string[] }): Promise<
    { id: number; action: string; listing_id: string | null; offer_id: string | null; sku: string | null }[]>;
  insert(rows: ActionInsert[]): Promise<InsertOutcome[]>;
}

export interface ProposeDeps {
  environment: EbayEnvironment;
  repo: ActionsRepo;
  proposer: string;
  newBatchId?: () => string;
  now?: () => Date;
}

export interface Preview {
  version: 1;
  computed_at: string;
  /** Always false in phase 1: there is no executor. */
  executes: false;
  action: ProposableAction;
  target: { listing_id: string | null; offer_id: string | null; sku: string | null };
  listing: Omit<MirrorRef, "card_id" | "listing_id" | "offer_id" | "sku"> | null;
  listing_kind: "inventory" | "legacy";
  card: { id: number; title: string; category: string; status: string } | null;
  card_match: "card_id" | "sku" | "listing_link" | "none";
  pc: boolean;
  ebay_call: string;
  change: { ending_reason: string } | { old_price: string | null; new_price: string };
  flags: string[];
}

type ItemResult =
  | { index: number; status: "created"; id: number; preview: Preview }
  | { index: number; status: "duplicate"; existing_id: number | null; message: string }
  | { index: number; status: "blocked_by_pc"; message: string; preview?: Preview }
  | { index: number; status: "invalid"; error: { code: string; message: string } };

interface Parsed {
  index: number;
  action: ProposableAction;
  listing_id: string | null;
  offer_id: string | null;
  sku: string | null;
  card_id: number | null;
  reason: string;
  params: Record<string, unknown>;
}

const idStr = (v: unknown, field: string): string | null => {
  if (v === undefined || v === null || v === "") return null;
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!ID_RE.test(s)) throw new ApiError(400, `invalid_${field}`, `${field} must be a numeric id`);
  return s;
};

function parseItem(raw: unknown, index: number): Parsed {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ApiError(400, "invalid_item", "each action must be an object");
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !ITEM_KEYS.has(k));
  if (unknown.length) {
    const hint = unknown.some((k) => /^(status|approved_by|approval_ref|approved_at)$/.test(k))
      ? " status and approval are not set here: actions are always created as proposed, and approval is recorded from Bowser Jr.'s chat"
      : "";
    throw new ApiError(400, "unknown_field", `unknown field(s): ${unknown.join(", ")}.${hint}`);
  }
  const action = o.action;
  if (action === "relist" || action === "create") {
    throw new ApiError(400, "unsupported_action", `${action} is not proposable yet (phase 4: needs a fulfillment policy)`);
  }
  if (action !== "end" && action !== "reprice") throw new ApiError(400, "invalid_action", "action must be end or reprice");

  const listing_id = idStr(o.listing_id, "listing_id");
  const offer_id = idStr(o.offer_id, "offer_id");
  const sku = o.sku === undefined || o.sku === null || o.sku === "" ? null
    : typeof o.sku === "string" ? assertSku(o.sku.trim()) : (() => { throw new ApiError(400, "invalid_sku", "invalid SKU"); })();
  if (!listing_id && !offer_id && !sku) throw new ApiError(400, "missing_target", "one of listing_id, offer_id or sku is required");

  let card_id: number | null = null;
  if (o.card_id !== undefined && o.card_id !== null) {
    if (typeof o.card_id !== "number" || !Number.isSafeInteger(o.card_id) || o.card_id <= 0) {
      throw new ApiError(400, "invalid_card_id", "card_id must be a positive integer");
    }
    card_id = o.card_id;
  }
  const reason = parseReason(o.reason);

  const p = o.params ?? {};
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new ApiError(400, "invalid_params", "params must be an object");
  const pr = p as Record<string, unknown>;
  const params: Record<string, unknown> = {};
  if (action === "end") {
    const extra = Object.keys(pr).filter((k) => k !== "ending_reason");
    if (extra.length) throw new ApiError(400, "invalid_params", `end takes only params.ending_reason (got ${extra.join(", ")})`);
    const er = pr.ending_reason ?? "NotAvailable";
    if (typeof er !== "string" || !(ENDING_REASONS as readonly string[]).includes(er)) {
      throw new ApiError(400, "invalid_params", `ending_reason must be one of ${ENDING_REASONS.join(", ")}`);
    }
    params.ending_reason = er;
  } else {
    const extra = Object.keys(pr).filter((k) => k !== "new_price");
    if (extra.length) throw new ApiError(400, "invalid_params", `reprice takes only params.new_price (got ${extra.join(", ")})`);
    params.new_price = parsePrice(pr.new_price, "new_price");
  }
  return { index, action, listing_id, offer_id, sku, card_id, reason, params };
}

export function parseBatchId(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !UUID_RE.test(v)) throw new ApiError(400, "invalid_batch_id", "batch_id must be a UUID");
  return v.toLowerCase();
}

/** `x-actor` names the proposer (e.g. "bowser"). Default "agent". */
export function proposerFrom(headers: Headers): string {
  const a = (headers.get("x-actor") ?? "").trim().replace(/[^\w.@-]/g, "").slice(0, 64);
  return a || "agent";
}

const targetKey = (t: { listing_id: string | null; offer_id: string | null; sku: string | null }) =>
  t.listing_id ?? t.offer_id ?? t.sku ?? "";

function ebayCall(action: ProposableAction, kind: "inventory" | "legacy", params: Record<string, unknown>): string {
  if (action === "end") {
    return kind === "inventory"
      ? "Inventory API POST /sell/inventory/v1/offer/{offerId}/withdraw (phase 2)"
      : `Trading API EndItems, up to 10 items per call, EndingReason=${String(params.ending_reason)} (phase 2; scope unverified, single-item live check first)`;
  }
  return kind === "inventory"
    ? "Inventory API POST /sell/inventory/v1/bulk_update_price_quantity (phase 2)"
    : "Trading API ReviseFixedPriceItem (legacy reprice; not built, phase 2+)";
}

export async function proposeActions(deps: ProposeDeps, body: Record<string, unknown>) {
  const now = deps.now?.() ?? new Date();
  const items = body.actions;
  if (!Array.isArray(items) || items.length === 0) throw new ApiError(400, "invalid_body", "body.actions must be a non-empty array");
  if (items.length > PROPOSE_MAX) throw new ApiError(400, "too_many_actions", `at most ${PROPOSE_MAX} actions per request`);
  const unknownTop = Object.keys(body).filter((k) => k !== "actions" && k !== "batch_id");
  if (unknownTop.length) throw new ApiError(400, "unknown_field", `unknown top-level field(s): ${unknownTop.join(", ")}`);
  const batchId = parseBatchId(body.batch_id) ?? (deps.newBatchId ?? randomUUID)();

  const results: ItemResult[] = [];
  const parsed: Parsed[] = [];
  items.forEach((raw, index) => {
    try {
      parsed.push(parseItem(raw, index));
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      results.push({ index, status: "invalid", error: { code: e.code, message: e.message } });
    }
  });

  const env = deps.environment;
  const owner = await deps.repo.ownerUserId();
  const uniqS = (xs: (string | null)[]) => [...new Set(xs.filter((x): x is string => !!x))];
  const mirror = await deps.repo.mirror(env, {
    listingIds: uniqS(parsed.map((p) => p.listing_id)),
    offerIds: uniqS(parsed.map((p) => p.offer_id)),
    skus: uniqS(parsed.map((p) => p.sku)),
  });
  const mByListing = new Map(mirror.filter((m) => m.listing_id).map((m) => [m.listing_id!, m]));
  const mByOffer = new Map(mirror.filter((m) => m.offer_id).map((m) => [m.offer_id!, m]));
  const mBySku = new Map(mirror.filter((m) => m.sku).map((m) => [m.sku!, m]));

  // Resolve targets from the mirror so the same listing named two ways dedupes.
  const resolved = parsed.map((p) => {
    const m = (p.listing_id && mByListing.get(p.listing_id)) || (p.offer_id && mByOffer.get(p.offer_id)) || (p.sku && mBySku.get(p.sku)) || null;
    return {
      p, m,
      listing_id: p.listing_id ?? m?.listing_id ?? null,
      offer_id: p.offer_id ?? m?.offer_id ?? null,
      sku: p.sku ?? m?.sku ?? null,
    };
  });

  const cards = await deps.repo.cards(owner, {
    ids: [...new Set([...resolved.map((r) => r.p.card_id), ...resolved.map((r) => r.m?.card_id ?? null)].filter((x): x is number => x !== null))],
    skus: uniqS(resolved.map((r) => r.sku)),
  });
  const cById = new Map(cards.map((c) => [c.id, c]));
  const cBySku = new Map(cards.filter((c) => c.sku).map((c) => [c.sku!, c]));

  const open = await deps.repo.openActions(env, {
    listingIds: uniqS(resolved.map((r) => r.listing_id)),
    offerIds: uniqS(resolved.map((r) => r.offer_id)),
    skus: uniqS(resolved.map((r) => r.sku)),
  });
  const openByKey = new Map(open.map((a) => [`${a.action}|${targetKey(a)}`, a.id]));

  const toInsert: { index: number; row: ActionInsert }[] = [];
  const seen = new Map<string, number>();
  for (const r of resolved) {
    const { p, m } = r;
    let card: CardRef | null = null;
    let match: Preview["card_match"] = "none";
    if (p.card_id !== null) {
      card = cById.get(p.card_id) ?? null;
      if (!card) {
        results.push({ index: p.index, status: "invalid", error: { code: "card_not_found", message: `card ${p.card_id} not found for the owner` } });
        continue;
      }
      match = "card_id";
    } else if (r.sku && cBySku.get(r.sku)) {
      card = cBySku.get(r.sku)!;
      match = "sku";
    } else if (m?.card_id && cById.get(m.card_id)) {
      card = cById.get(m.card_id)!;
      match = "listing_link";
    }
    const pc = card?.category === "pc";
    const kind: Preview["listing_kind"] = r.offer_id ? "inventory" : "legacy";
    const flags: string[] = [];
    if (!m) flags.push("not_in_mirror");
    if (m && m.status === "ended") flags.push("mirror_says_ended");
    if (match === "none") flags.push("card_match_none");
    if (pc) flags.push(p.action === "end" ? "pc_card_end_allowed" : "pc_card");
    if (p.action === "reprice" && kind === "legacy") flags.push("legacy_reprice_not_built");

    const preview: Preview = {
      version: 1,
      computed_at: now.toISOString(),
      executes: false,
      action: p.action,
      target: { listing_id: r.listing_id, offer_id: r.offer_id, sku: r.sku },
      listing: m ? {
        title: m.title, price: m.price, currency: m.currency, source: m.source, status: m.status,
        watch_count: m.watch_count, last_seen_at: m.last_seen_at,
      } : null,
      listing_kind: kind,
      card: card ? { id: card.id, title: card.title, category: card.category, status: card.status } : null,
      card_match: match,
      pc,
      ebay_call: ebayCall(p.action, kind, p.params),
      change: p.action === "end"
        ? { ending_reason: String(p.params.ending_reason) }
        : { old_price: m?.price ?? null, new_price: String(p.params.new_price) },
      flags,
    };

    if (pc && p.action !== "end") {
      results.push({ index: p.index, status: "blocked_by_pc",
        message: `card ${card!.id} is personal collection (category pc): it cannot be repriced. Ending its listing is allowed.`, preview });
      continue;
    }
    const key = `${p.action}|${targetKey(r)}`;
    if (openByKey.has(key)) {
      results.push({ index: p.index, status: "duplicate", existing_id: openByKey.get(key)!, message: "an open action already exists for this target" });
      continue;
    }
    if (seen.has(key)) {
      results.push({ index: p.index, status: "duplicate", existing_id: null, message: `same target as item ${seen.get(key)} in this request` });
      continue;
    }
    seen.set(key, p.index);
    toInsert.push({
      index: p.index,
      row: {
        user_id: owner, environment: env, action: p.action,
        listing_id: r.listing_id, offer_id: r.offer_id, sku: r.sku, card_id: card?.id ?? null,
        params: p.params, reason: p.reason, proposed_by: deps.proposer, batch_id: batchId,
        status: "proposed", preview,
      },
    });
  }

  const outcomes = toInsert.length ? await deps.repo.insert(toInsert.map((t) => t.row)) : [];
  outcomes.forEach((o, i) => {
    const { index, row } = toInsert[i];
    if (o.ok) results.push({ index, status: "created", id: o.id, preview: row.preview });
    else if (o.kind === "duplicate") results.push({ index, status: "duplicate", existing_id: null, message: o.message });
    else if (o.kind === "blocked_by_pc") results.push({ index, status: "blocked_by_pc", message: o.message, preview: row.preview });
    else results.push({ index, status: "invalid", error: { code: "rejected_by_database", message: o.message } });
  });

  results.sort((a, b) => a.index - b.index);
  const summary = { received: items.length, created: 0, duplicate: 0, blocked_by_pc: 0, invalid: 0 };
  for (const r of results) summary[r.status]++;
  return {
    batch_id: batchId,
    environment: env,
    proposed_by: deps.proposer,
    summary,
    results,
    note: "Proposed only. Nothing was sent to eBay. Approval is recorded from Bowser Jr.'s chat (status approved, approved_by johnny, approval_ref); execution is phase 2.",
  };
}

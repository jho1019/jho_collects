import { randomUUID } from "node:crypto";
import type { EbayEnvironment, Env } from "../config";
import {
  buildCardListing, CARD_DATA_ERRORS, type CardForListing, type CardListing, type PrimaryImageRow,
} from "../card-listing/builder";
import { listingPayloadHash, shortHash } from "../card-listing/hash";
import { previewText, type PolicyLine } from "../card-listing/preview";
import { ApiError } from "../errors";
import { parsePrice } from "../money";
import { assertSku } from "../offers";
import {
  createPolicyOverrides, fulfillmentPolicyName, RAW_ENVELOPE_POLICY_ID, SLABS_TRACKED_POLICY_ID,
} from "../card-listing/fulfillment";
import { resolvePolicies, validId, type ResolvedPolicies } from "../policies";
import { parseReason } from "../price";

// Propose listing actions (schema/030 listing_actions). This module NEVER
// talks to eBay: it holds no HTTP client and no token. It validates the
// request, resolves each target against the local mirror (ebay_listings) and
// the owner's cards, builds a preview of what the phase-2 executor WOULD do,
// and inserts rows as 'proposed'. Approval happens in Bowser Jr.'s chat and is
// recorded by a connector UPDATE; execution is phase 2. Neither is here.
//
// create (card -> new eBay listing): targets a card_id only, carries the
// proposed price in params.price, and previews the exact payloads from
// card-listing/builder.ts plus a plain-text `preview_text` for chat. It never
// writes cards.sku: the generated "card-<id>" is persisted only when the
// create executes (create-executor.ts). publish: a SEPARATE action on the same
// card, needing its own approval; the create executor never publishes.

export const PROPOSE_MAX = 200;
/** end and reprice (phase 1), create and publish (card listings, schema/035). relist is not proposable yet. */
export const PROPOSABLE_ACTIONS = ["end", "reprice", "create", "publish"] as const;
export type ProposableAction = (typeof PROPOSABLE_ACTIONS)[number];
/** Actions that target a card (card_id), never an existing listing. */
const CARD_ACTIONS = new Set<ProposableAction>(["create", "publish"]);
/** Trading EndItems EndingReason values. */
export const ENDING_REASONS = ["NotAvailable", "Incorrect", "LostOrBroken", "OtherListingError", "SellToHighBidder", "Sold"] as const;
export const OPEN_STATUSES = ["proposed", "approved", "executing"] as const;

const CREATE_PARAMS = new Set(["price", "card_condition", "fulfillment_policy_id"]);
const ITEM_KEYS =new Set(["action", "listing_id", "offer_id", "sku", "reason", "params", "card_id"]);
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
  /** OPEN actions (proposed/approved/executing) for these targets. cardIds: card-targeted actions (create / publish). */
  openActions(env: EbayEnvironment, q: { listingIds: string[]; offerIds: string[]; skus: string[]; cardIds?: number[] }): Promise<
    { id: number; action: string; listing_id: string | null; offer_id: string | null; sku: string | null; card_id?: number | null }[]>;
  insert(rows: ActionInsert[]): Promise<InsertOutcome[]>;
  /** create previews: the owner's cards with the builder's columns, and their card_primary_images rows. */
  listingData(owner: string, cardIds: number[]): Promise<{ cards: CardForListing[]; images: PrimaryImageRow[]; warnings: string[] }>;
  /** ebay_config key/values for this environment. */
  config(env: EbayEnvironment): Promise<Record<string, string>>;
}

export interface ProposeDeps {
  environment: EbayEnvironment;
  repo: ActionsRepo;
  proposer: string;
  newBatchId?: () => string;
  now?: () => Date;
  /** Env for policy ids (EBAY_*_POLICY_ID, EBAY_MERCHANT_LOCATION_KEY). Default {}: ebay_config only. */
  env?: Env;
  /** Default EBAY_US. */
  marketplaceId?: string;
}

/** What a create proposal would send, computed from the card at propose time. */
export interface CreatePreview {
  sku: string;
  sku_source: CardListing["sku_source"];
  title: string;
  price: string | null;
  condition: CardListing["condition"];
  aspects: Record<string, string[]>;
  photo_count: number;
  photos: CardListing["photos"];
  policies: PolicyLine[];
  errors: CardListing["errors"];
  warnings: string[];
  /** card-listing/hash.ts over the payloads + photo sha256s; also stored in params.payload_hash. */
  payload_hash: string;
  /** Exact payloads (image URLs are placeholders until the Media API upload). Omitted if the preview would exceed 16 KB. */
  payloads?: { inventoryItem: CardListing["inventoryItem"]; offer: CardListing["offer"] };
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
  change: { ending_reason: string } | { old_price: string | null; new_price: string } | { price: string } | { publish: true };
  flags: string[];
  /** create only. */
  create?: CreatePreview;
  /** create / publish: plain text for Bowser Jr. to paste into chat. */
  preview_text?: string;
}

type ItemResult =
  | { index: number; status: "created"; id: number; preview: Preview; preview_text?: string }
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
  if (action === "relist") {
    throw new ApiError(400, "unsupported_action", "relist is not proposable yet");
  }
  if (action !== "end" && action !== "reprice" && action !== "create" && action !== "publish") {
    throw new ApiError(400, "invalid_action", `action must be one of ${PROPOSABLE_ACTIONS.join(", ")}`);
  }
  if (action === "create" || action === "publish") return parseCardItem(o, action, index);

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

/** create / publish: {action, card_id, reason, params}. No listing target: the SKU is computed, never supplied. */
function parseCardItem(o: Record<string, unknown>, action: "create" | "publish", index: number): Parsed {
  for (const k of ["listing_id", "offer_id", "sku"]) {
    if (o[k] !== undefined && o[k] !== null && o[k] !== "") {
      throw new ApiError(400, "invalid_target", `${action} takes card_id only (no ${k}): the SKU is cards.sku or a generated card-<id>`);
    }
  }
  if (typeof o.card_id !== "number" || !Number.isSafeInteger(o.card_id) || o.card_id <= 0) {
    throw new ApiError(400, "invalid_card_id", `${action} needs card_id (a positive integer)`);
  }
  const reason = parseReason(o.reason);
  const p = o.params ?? {};
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new ApiError(400, "invalid_params", "params must be an object");
  const pr = p as Record<string, unknown>;
  const params: Record<string, unknown> = {};
  if (action === "create") {
    const extra = Object.keys(pr).filter((k) => !CREATE_PARAMS.has(k));
    if (extra.length) {
      throw new ApiError(400, "invalid_params",
        `create takes only params.price, params.card_condition and params.fulfillment_policy_id (got ${extra.join(", ")})`);
    }
    if (pr.price === undefined || pr.price === null || pr.price === "") throw new ApiError(400, "invalid_params", "create needs params.price (the approved listing price)");
    params.price = parsePrice(pr.price, "price");
    if (pr.card_condition !== undefined && pr.card_condition !== null) {
      if (typeof pr.card_condition !== "string" || !pr.card_condition.trim() || pr.card_condition.length > 60) {
        throw new ApiError(400, "invalid_params", "card_condition must be a short string (ungraded cards only), e.g. \"near mint or better\"");
      }
      params.card_condition = pr.card_condition.trim();
    }
    // Explicit shipping policy for this listing (card-listing/fulfillment.ts). Never auto-picked.
    if (pr.fulfillment_policy_id !== undefined) {
      const f = pr.fulfillment_policy_id;
      if (typeof f !== "string" || !validId(f.trim())) {
        throw new ApiError(400, "invalid_params",
          `fulfillment_policy_id must be an eBay policy id string, e.g. "${SLABS_TRACKED_POLICY_ID}" (Slabs - Tracked) or "${RAW_ENVELOPE_POLICY_ID}" (Raw - Envelope)`);
      }
      params.fulfillment_policy_id = f.trim();
    }
  } else if (Object.keys(pr).length) {
    throw new ApiError(400, "invalid_params", "publish takes no params");
  }
  return { index, action, listing_id: null, offer_id: null, sku: null, card_id: o.card_id, reason, params };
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

/** Same key as the 030 open-action unique index: listing_id, offer_id, sku, then card. */
const targetKey = (t: { listing_id: string | null; offer_id: string | null; sku: string | null; card_id?: number | null }) =>
  t.listing_id ?? t.offer_id ?? t.sku ?? (t.card_id ? `card:${t.card_id}` : "");

function ebayCall(action: ProposableAction, kind: "inventory" | "legacy", params: Record<string, unknown>): string {
  if (action === "create") {
    return "Media API createImageFromFile (front, back), Inventory API PUT /sell/inventory/v1/inventory_item/{sku}, " +
      "POST /sell/inventory/v1/offer — offer left UNPUBLISHED (publish is a separate approved action)";
  }
  if (action === "publish") return "Inventory API POST /sell/inventory/v1/offer/{offerId}/publish (needs its own approval, after a succeeded create)";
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

  const cardActionIds = [...new Set(resolved.filter((r) => CARD_ACTIONS.has(r.p.action)).map((r) => r.p.card_id!))];
  const open = await deps.repo.openActions(env, {
    listingIds: uniqS(resolved.map((r) => r.listing_id)),
    offerIds: uniqS(resolved.map((r) => r.offer_id)),
    skus: uniqS(resolved.map((r) => r.sku)),
    cardIds: cardActionIds,
  });
  const openByKey = new Map(open.map((a) => [`${a.action}|${targetKey(a)}`, a.id]));

  // create previews: card data, photos, policies. Read-only; no eBay.
  const createIds = [...new Set(resolved.filter((r) => r.p.action === "create").map((r) => r.p.card_id!))];
  let listing: Awaited<ReturnType<ActionsRepo["listingData"]>> = { cards: [], images: [], warnings: [] };
  // Policies per distinct request override ("" = none: env / ebay_config, as before).
  const policiesByOverride = new Map<string, ResolvedPolicies>();
  if (createIds.length) {
    listing = await deps.repo.listingData(owner, createIds);
    const config = await deps.repo.config(env);
    for (const r of resolved.filter((x) => x.p.action === "create")) {
      const overrides = createPolicyOverrides(r.p.params);
      const key = overrides.fulfillmentPolicyId ?? "";
      if (!policiesByOverride.has(key)) {
        policiesByOverride.set(key, await resolvePolicies({ overrides, env: deps.env ?? {}, config, lookup: null }));
      }
    }
  }
  const policiesFor = (p: Parsed) => policiesByOverride.get(createPolicyOverrides(p.params).fulfillmentPolicyId ?? "") ?? null;
  const lById = new Map(listing.cards.map((c) => [c.id, c]));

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
    if (CARD_ACTIONS.has(p.action)) {
      const out = cardActionPreview(p, card!, pc, lById.get(card!.id) ?? null, listing, policiesFor(p), deps, now);
      if ("invalid" in out) {
        results.push({ index: p.index, status: "invalid", error: out.invalid });
        continue;
      }
      const key = `${p.action}|card:${card!.id}`;
      if (pc) {
        results.push({ index: p.index, status: "blocked_by_pc",
          message: `card ${card!.id} is personal collection (category pc): it cannot be listed or published.`, preview: out.preview });
        continue;
      }
      if (openByKey.has(key)) {
        results.push({ index: p.index, status: "duplicate", existing_id: openByKey.get(key)!, message: `an open ${p.action} already exists for card ${card!.id}` });
        continue;
      }
      if (seen.has(key)) {
        results.push({ index: p.index, status: "duplicate", existing_id: null, message: `same card as item ${seen.get(key)} in this request` });
        continue;
      }
      seen.set(key, p.index);
      toInsert.push({
        index: p.index,
        row: {
          user_id: owner, environment: env, action: p.action, listing_id: null, offer_id: null,
          // Never the generated SKU: cards.sku is written only when the create executes.
          sku: null, card_id: card!.id,
          // create: params.payload_hash pins the approved payloads (card-listing/hash.ts); the executor refuses on mismatch.
          params: out.payloadHash ? { ...p.params, payload_hash: out.payloadHash } : p.params, reason: p.reason, proposed_by: deps.proposer,
          batch_id: batchId, status: "proposed", preview: out.preview,
        },
      });
      continue;
    }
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
    if (o.ok) {
      results.push({ index, status: "created", id: o.id, preview: row.preview,
        ...(row.preview.preview_text ? { preview_text: row.preview.preview_text.replace(/^eBay (CREATE|PUBLISH) proposal/, `eBay $1 proposal #${o.id}`) } : {}) });
    }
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

/** Stored preview cap: the 030 CHECK is pg_column_size(preview) <= 16384; stay well under it. */
const PREVIEW_MAX_CHARS = 14_000;

function cardActionPreview(
  p: Parsed, card: CardRef, pc: boolean, full: CardForListing | null,
  listing: { images: PrimaryImageRow[]; warnings: string[] }, policies: ResolvedPolicies | null,
  deps: ProposeDeps, now: Date,
): { preview: Preview; payloadHash?: string } | { invalid: { code: string; message: string } } {
  const base: Preview = {
    version: 1,
    computed_at: now.toISOString(),
    executes: false,
    action: p.action,
    target: { listing_id: null, offer_id: null, sku: card.sku },
    listing: null,
    listing_kind: "inventory",
    card: { id: card.id, title: card.title, category: card.category, status: card.status },
    card_match: "card_id",
    pc,
    ebay_call: ebayCall(p.action, "inventory", p.params),
    change: p.action === "create" ? { price: String(p.params.price) } : { publish: true },
    flags: pc ? ["pc_card"] : [],
  };
  if (p.action === "publish") {
    base.preview_text = [
      `eBay PUBLISH proposal — card ${card.id} "${card.title}"`,
      "Publishes the UNPUBLISHED offer made by this card's succeeded create. Needs its own approval",
      "(approved_by johnny + an approval_ref different from the create's). The executor refuses otherwise.",
    ].join("\n");
    return { preview: base };
  }
  if (!full || !policies) return { invalid: { code: "card_not_found", message: `card ${card.id} not found for the owner` } };

  const l = buildCardListing({
    card: full, images: listing.images, price: p.params.price, policies,
    marketplaceId: deps.marketplaceId ?? "EBAY_US", cardCondition: (p.params.card_condition as string | undefined) ?? null,
  });
  l.warnings.push(...listing.warnings);
  const cardErrors = l.errors.filter((e) => CARD_DATA_ERRORS.has(e.code) && e.code !== "personal_collection");
  if (cardErrors.length && !pc) {
    return { invalid: { code: "card_not_listable", message: cardErrors.map((e) => e.message).join("; ").slice(0, 500) } };
  }
  const policyLines: PolicyLine[] = ([
    ["fulfillment", "fulfillmentPolicyId"], ["payment", "paymentPolicyId"], ["return", "returnPolicyId"], ["location", "merchantLocationKey"],
  ] as const).map(([name, f]) => ({
    name, id: policies[f], source: policies.sources[f],
    ...(name === "fulfillment" && fulfillmentPolicyName(policies[f]) ? { label: fulfillmentPolicyName(policies[f]) } : {}),
  }));

  for (const e of l.errors) base.flags.push(e.code);
  if (l.sku_source === "generated") base.flags.push("sku_generated_at_execution");
  const payloadHash = listingPayloadHash(l);
  base.create = {
    payload_hash: payloadHash,
    sku: l.sku, sku_source: l.sku_source, title: l.title, price: l.price, condition: l.condition, aspects: l.aspects,
    photo_count: l.photos.length, photos: l.photos, policies: policyLines, errors: l.errors, warnings: l.warnings,
    payloads: { inventoryItem: l.inventoryItem, offer: l.offer },
  };
  base.preview_text = `${previewText(l, { policies: policyLines })}\nApproval: payload ${shortHash(payloadHash)} — the executor refuses (stale_approval) if the card, photos, price or policies change before it runs`;
  if (JSON.stringify(base).length > PREVIEW_MAX_CHARS) {
    delete base.create.payloads;
    base.flags.push("payloads_omitted_size");
  }
  if (JSON.stringify(base).length > PREVIEW_MAX_CHARS) {
    base.create.photos = [];
    base.preview_text = `${base.preview_text.slice(0, 3800)}\nApproval: payload ${shortHash(payloadHash)}`;
    base.flags.push("preview_truncated");
  }
  return { preview: base, payloadHash };
}

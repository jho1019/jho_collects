import type { EbayEnvironment, Env } from "../config";
import {
  buildCardListing, type CardForListing, type CardListing, type PlannedPhoto, type PrimaryImageRow,
} from "../card-listing/builder";
import { createPolicyOverrides } from "../card-listing/fulfillment";
import { listingPayloadHash } from "../card-listing/hash";
import type { InventoryItemPayload, OfferPayload } from "../cdp/payloads";
import { ApiError, EbayApiError } from "../errors";
import { CREATE_IMAGE_FROM_FILE_PATH, type UploadedImage } from "../media";
import type { Offer } from "../offers";
import { resolvePolicies } from "../policies";

// Executor for approved card listings (schema/030 listing_actions + 035).
//
//   create   Media API createImageFromFile (front, then back)
//            -> PUT  /sell/inventory/v1/inventory_item/{sku}
//            -> GET  /sell/inventory/v1/offer?sku=   (reuse an existing offer)
//            -> POST /sell/inventory/v1/offer        (only if none exists)
//            and STOPS: the offer stays UNPUBLISHED. The create deps type has
//            no publish call at all.
//   publish  POST /sell/inventory/v1/offer/{offerId}/publish, from a SEPARATE
//            'publish' row with its OWN approval (approved_by johnny and an
//            approval_ref different from the create's).
//
// DRY RUN IS THE DEFAULT. A dry run reads the database only, makes no eBay
// call and no write, and works on a merely proposed row (its approval status
// is reported, not required). A real run needs `execute: true` AND the row
// approved (status approved, approved_by 'johnny', approval_ref), then moves it
// through listing_action_claim / listing_action_finish.
//
// Idempotent: a succeeded create is never re-sent; PUT inventory_item is
// create-or-replace; an existing offer for the SKU is reused, never doubled;
// photo uploads are remembered in ebay_listing_images by sha256. A run that
// died mid-way leaves the row 'executing'; `resume: true` continues it.
//
// Stale approvals: the create proposal pinned params.payload_hash
// (card-listing/hash.ts: the payloads minus image URLs, plus the photo
// sha256s). Both executors rebuild from the CURRENT card, photos, price and
// policies and recompute it the same way; a missing or different hash refuses
// with refused_code 'stale_approval' (cancel and propose again). A dry run
// reports it as `stale` instead of refusing. publish checks the create's hash
// too, so a card edited after the create cannot go live unreviewed.
//
// Policy ids come from env / ebay_config, or for fulfillment an explicit
// approved params.fulfillment_policy_id (resolvePolicies request override, no
// account lookup): nothing is auto-picked on a real run either.

export interface ActionRow {
  id: number;
  user_id: string;
  environment: EbayEnvironment;
  action: string;
  card_id: number | null;
  sku: string | null;
  params: Record<string, unknown>;
  reason: string;
  status: string;
  approved_by: string | null;
  approval_ref: string | null;
  result: Record<string, unknown> | null;
}

export interface StoredImage {
  side: "front" | "back";
  sha256: string;
  image_url: string;
  expires_at: string | null;
}

export interface ListingEvent {
  environment: EbayEnvironment;
  action: "create" | "publish";
  action_id: number;
  card_id: number;
  offer_id: string | null;
  sku: string | null;
  listing_id: string | null;
  reason: string;
  status: "succeeded" | "failed";
  http_status: number | null;
  error: string | null;
  actor: string;
}

export interface ExecutorRepo {
  action(id: number): Promise<ActionRow | null>;
  card(owner: string, cardId: number): Promise<CardForListing | null>;
  primaryImages(owner: string, cardId: number): Promise<PrimaryImageRow[]>;
  config(environment: EbayEnvironment): Promise<Record<string, string>>;
  /** The card holding this SKU for the owner, if any (cards_sku_uniq). */
  cardIdForSku(owner: string, sku: string): Promise<number | null>;
  /** listing_action_claim: approved -> executing. null when the row was not approved. */
  claim(id: number): Promise<ActionRow | null>;
  /** listing_action_finish: executing -> succeeded | failed | blocked. */
  finish(id: number, status: "succeeded" | "failed" | "blocked", httpStatus: number | null, result: Record<string, unknown>, error: string | null): Promise<void>;
  uploadedImages(environment: EbayEnvironment, cardId: number): Promise<StoredImage[]>;
  saveUploadedImage(environment: EbayEnvironment, cardId: number, actionId: number, img: StoredImage): Promise<void>;
  /** UPDATE cards SET sku WHERE id AND user_id AND sku IS NULL. */
  setCardSkuIfNull(owner: string, cardId: number, sku: string): Promise<void>;
  /** ebay_listings upsert on (environment, sku). */
  linkListing(environment: EbayEnvironment, l: { sku: string; offer_id: string; listing_id: string | null; card_id: number; title: string; price: string; status: "unpublished" | "published" }): Promise<void>;
  logEvent(e: ListingEvent): Promise<void>;
  /** The newest succeeded create for this card. */
  succeededCreate(environment: EbayEnvironment, cardId: number): Promise<ActionRow | null>;
  /** After publish: cards.status listed, list_channel ebay, list_price, listed_on (held / listed cards only). */
  markCardListed(owner: string, cardId: number, price: string, on: string): Promise<void>;
}

/** The eBay calls the create path may make. Deliberately no publish. */
export interface CreateCalls {
  uploadImage(img: { bytes: Uint8Array; mime: string; filename: string }): Promise<UploadedImage>;
  putInventoryItem(sku: string, body: Omit<InventoryItemPayload, "sku">): Promise<void>;
  getOffersBySku(sku: string): Promise<Offer[]>;
  createOffer(offer: OfferPayload): Promise<string>;
}

export interface PublishCalls {
  publishOffer(offerId: string): Promise<{ listingId?: string; warnings: string[] }>;
}

export interface ExecutorDeps {
  environment: EbayEnvironment;
  marketplaceId: string;
  env: Env;
  repo: ExecutorRepo;
  /** Bucket object -> bytes (card-images/listing.ts listingImageBytes). Real runs only. */
  imageBytes?: (photo: PlannedPhoto) => Promise<Uint8Array>;
  /** Real runs only; never touched by a dry run. */
  ebay?: CreateCalls & Partial<PublishCalls>;
  now?: () => Date;
  actor?: string;
}

export interface RunOptions {
  /** false (default) = dry run. */
  execute?: boolean;
  /** Continue a row left 'executing' by a run that died. */
  resume?: boolean;
}

export type Step =
  | { step: "upload_image"; side: "front" | "back"; bucket: "card-images"; path: string; mime: string; sha256: string;
      request: string; reuse?: string; image_url?: string }
  | { step: "put_inventory_item"; method: "PUT"; path: string; body: Omit<InventoryItemPayload, "sku"> }
  | { step: "get_offers_by_sku"; method: "GET"; path: string; found?: string[] }
  | { step: "create_offer"; method: "POST"; path: string; body: OfferPayload; skipped?: string; offer_id?: string }
  | { step: "publish_offer"; method: "POST"; path: string; listing_id?: string }
  | { step: "persist"; writes: string[] };

export interface ExecReport {
  action_id: number;
  action: "create" | "publish";
  mode: "dry_run" | "execute";
  outcome: "dry_run" | "refused" | "already_succeeded" | "succeeded" | "failed";
  refused?: string;
  /** Machine-readable refusal, e.g. "stale_approval". */
  refused_code?: string;
  /** create / publish: the approved payload hash vs one rebuilt from current data. stale = missing or different. */
  approval_hash?: { approved: string | null; current: string; stale: boolean };
  approval: { status: string; approved_by: string | null; approval_ref: string | null; approved: boolean; note: string };
  card_id: number | null;
  sku?: string;
  sku_source?: CardListing["sku_source"];
  title?: string;
  price?: string | null;
  steps: Step[];
  errors: string[];
  warnings: string[];
  offer_id?: string;
  listing_id?: string;
  published: boolean;
  result?: Record<string, unknown> | null;
}

export function approvalOf(row: Pick<ActionRow, "status" | "approved_by" | "approval_ref">): ExecReport["approval"] {
  const approved = row.approved_by === "johnny" && !!row.approval_ref?.trim()
    && ["approved", "executing", "succeeded"].includes(row.status);
  return {
    status: row.status, approved_by: row.approved_by, approval_ref: row.approval_ref, approved,
    note: approved ? "approved by johnny" : `NOT APPROVED (status ${row.status}${row.approved_by ? `, approved_by ${row.approved_by}` : ""}): a real run would refuse`,
  };
}

const inventoryPath = (sku: string) => `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`;
const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e)).slice(0, 1000);
const httpOf = (e: unknown) => (e instanceof EbayApiError ? e.upstreamStatus : e instanceof ApiError ? e.status : null);

function base(row: ActionRow, action: "create" | "publish", execute: boolean): ExecReport {
  return {
    action_id: row.id, action, mode: execute ? "execute" : "dry_run", outcome: execute ? "failed" : "dry_run",
    approval: approvalOf(row), card_id: row.card_id, steps: [], errors: [], warnings: [], published: false,
  };
}

const refuse = (r: ExecReport, why: string, code?: string): ExecReport =>
  ({ ...r, outcome: "refused", refused: why, ...(code ? { refused_code: code } : {}) });

const STALE = "stale_approval";

/** Rebuild a create's listing from current data (card, photos, ebay_config/env policies) with the approved params. */
async function rebuild(deps: ExecutorDeps, owner: string, card: CardForListing, params: Record<string, unknown>) {
  const [images, config] = await Promise.all([deps.repo.primaryImages(owner, card.id), deps.repo.config(deps.environment)]);
  // Same overrides as propose.ts: an approved params.fulfillment_policy_id is
  // sent on the offer and is covered by the payload hash (offer.listingPolicies).
  const policies = await resolvePolicies({ overrides: createPolicyOverrides(params), env: deps.env, config, lookup: null });
  const input = {
    card, images, price: params.price, policies, marketplaceId: deps.marketplaceId,
    cardCondition: typeof params.card_condition === "string" ? params.card_condition : null,
  };
  const plan = buildCardListing(input);
  return { input, plan, hash: listingPayloadHash(plan) };
}

function approvalHash(params: Record<string, unknown>, current: string): NonNullable<ExecReport["approval_hash"]> {
  const approved = typeof params.payload_hash === "string" ? params.payload_hash : null;
  return { approved, current, stale: approved !== current };
}

const staleMessage = (h: NonNullable<ExecReport["approval_hash"]>, createId: number) => h.approved
  ? `the listing changed since create ${createId} was approved (approved payload ${h.approved}, now ${h.current}): the card, its photos, the price or the policies were edited. Cancel action ${createId} and propose again so Johnny approves what will actually be sent`
  : `create ${createId} has no approved payload hash (proposed before approvals were pinned). Cancel it and propose again so Johnny approves what will actually be sent`;

async function load(deps: ExecutorDeps, actionId: number) {
  const row = await deps.repo.action(actionId);
  if (!row) throw new ApiError(404, "action_not_found", `listing action ${actionId} not found`);
  if (row.environment !== deps.environment) {
    throw new ApiError(409, "wrong_environment", `listing action ${actionId} is ${row.environment}, this run is ${deps.environment}`);
  }
  return row;
}

/** Status / approval gate for a real run. Returns a refusal reason, or null to proceed. */
function gate(row: ActionRow, opts: RunOptions): string | null {
  const a = approvalOf(row);
  if (row.status === "executing" && !opts.resume) {
    return `action ${row.id} is already executing (a concurrent run, or one that died); re-run with resume to continue it`;
  }
  if (row.status !== "approved" && row.status !== "executing") return `action ${row.id} is ${row.status}, not approved`;
  if (!a.approved) return `action ${row.id} needs approved_by 'johnny' and an approval_ref`;
  return null;
}

// ======================================================================= create

export async function executeCreate(deps: ExecutorDeps, actionId: number, opts: RunOptions = {}): Promise<ExecReport> {
  const execute = opts.execute === true;
  const row = await load(deps, actionId);
  const r = base(row, "create", execute);
  if (row.action !== "create") return refuse(r, `action ${row.id} is ${row.action}, not create`);
  if (!row.card_id) return refuse(r, `action ${row.id} has no card_id`);

  if (execute && row.status === "succeeded") {
    return { ...r, outcome: "already_succeeded", result: row.result, offer_id: String(row.result?.offer_id ?? "") || undefined,
      warnings: ["already executed: nothing sent to eBay again"] };
  }
  if (execute) {
    const why = gate(row, opts);
    if (why) return refuse(r, why);
  }

  const owner = row.user_id;
  const card = await deps.repo.card(owner, row.card_id);
  if (!card) return refuse(r, `card ${row.card_id} not found for the action's owner`);
  const [{ input, plan, hash }, stored] = await Promise.all([
    rebuild(deps, owner, card, row.params),
    deps.repo.uploadedImages(deps.environment, card.id),
  ]);
  const h = approvalHash(row.params, hash);
  Object.assign(r, { sku: plan.sku, sku_source: plan.sku_source, title: plan.title, price: plan.price, approval_hash: h });
  r.errors.push(...plan.errors.map((e) => `[${e.code}] ${e.message}`));
  r.warnings.push(...plan.warnings);

  const skuHolder = await deps.repo.cardIdForSku(owner, plan.sku);
  if (skuHolder !== null && skuHolder !== card.id) r.errors.push(`[sku_conflict] SKU ${plan.sku} already belongs to card ${skuHolder}`);

  const now = deps.now?.() ?? new Date();
  const reusable = (p: PlannedPhoto) => stored.find((s) => s.side === p.side && s.sha256 === p.sha256
    && (!s.expires_at || new Date(s.expires_at).getTime() > now.getTime() + 24 * 3600_000));

  // ---- the plan (dry run and real run alike)
  const itemBody = withoutSku(plan.inventoryItem);
  for (const p of plan.photos) {
    const reuse = reusable(p);
    r.steps.push({ step: "upload_image", side: p.side, bucket: p.bucket, path: p.path, mime: p.mime, sha256: p.sha256,
      request: `POST {apim}${CREATE_IMAGE_FROM_FILE_PATH} (multipart "image")`, ...(reuse ? { reuse: reuse.image_url } : {}) });
  }
  r.steps.push({ step: "put_inventory_item", method: "PUT", path: inventoryPath(plan.sku), body: itemBody });
  r.steps.push({ step: "get_offers_by_sku", method: "GET", path: `/sell/inventory/v1/offer?sku=${encodeURIComponent(plan.sku)}&marketplace_id=${deps.marketplaceId}` });
  r.steps.push({ step: "create_offer", method: "POST", path: "/sell/inventory/v1/offer", body: plan.offer });
  r.steps.push({ step: "persist", writes: [
    plan.sku_source === "generated" ? `cards.sku = '${plan.sku}' for card ${card.id} (only while null)` : "cards.sku unchanged",
    `ebay_listings (${deps.environment}, sku ${plan.sku}) -> offer id, status unpublished, card ${card.id}`,
    "listing_events: create",
    `listing_actions ${row.id}: executing -> succeeded (result: sku, offer_id, image_urls)`,
  ] });

  if (!execute) {
    r.warnings.push("DRY RUN: no eBay call and no database write was made. Image URLs in the payload are placeholders until the Media API upload.");
    if (!r.approval.approved) r.warnings.push(r.approval.note);
    if (h.stale) r.warnings.push(`STALE APPROVAL: a real run would refuse (${STALE}): ${staleMessage(h, row.id)}`);
    return r;
  }
  if (h.stale) return refuse(r, staleMessage(h, row.id), STALE);
  if (r.errors.length) return refuse(r, "the listing cannot be built; fix the errors (nothing was claimed or sent)");
  if (!deps.ebay || !deps.imageBytes) throw new ApiError(500, "internal_error", "create executor: no eBay client for a real run");

  // ---- real run
  if (row.status === "approved") {
    const claimed = await deps.repo.claim(row.id);
    if (!claimed) return refuse(r, `action ${row.id} could not be claimed (no longer approved)`);
  }
  r.outcome = "failed";
  const ebay = deps.ebay;
  const imageUrls: string[] = [];
  let offerId: string | undefined;
  try {
    if (plan.sku_source === "generated") await deps.repo.setCardSkuIfNull(owner, card.id, plan.sku);

    for (const [i, p] of plan.photos.entries()) {
      const step = r.steps[i] as Extract<Step, { step: "upload_image" }>;
      if (step.reuse) {
        imageUrls.push(step.reuse);
        continue;
      }
      const bytes = await deps.imageBytes(p);
      const up = await ebay.uploadImage({ bytes, mime: p.mime, filename: `${plan.sku}-${p.side}.${p.mime === "image/png" ? "png" : p.mime === "image/webp" ? "webp" : "jpg"}` });
      step.image_url = up.imageUrl;
      imageUrls.push(up.imageUrl);
      await deps.repo.saveUploadedImage(deps.environment, card.id, row.id, { side: p.side, sha256: p.sha256, image_url: up.imageUrl, expires_at: up.expiresAt });
    }

    const built = buildCardListing({ ...input, imageUrls });
    if (!built.ok) throw new ApiError(422, "build_failed", built.errors.map((e) => e.message).join("; "));
    if (listingPayloadHash(built) !== hash) throw new ApiError(409, STALE, "payload changed during the run (image URLs only may differ); nothing more sent");
    const body = withoutSku(built.inventoryItem);
    (r.steps.find((s) => s.step === "put_inventory_item") as Extract<Step, { step: "put_inventory_item" }>).body = body;
    await ebay.putInventoryItem(built.sku, body);

    const existing = (await ebay.getOffersBySku(built.sku)).filter((o) => !o.marketplaceId || o.marketplaceId === deps.marketplaceId);
    const lookup = r.steps.find((s) => s.step === "get_offers_by_sku") as Extract<Step, { step: "get_offers_by_sku" }>;
    lookup.found = existing.map((o) => o.offerId);
    const offerStep = r.steps.find((s) => s.step === "create_offer") as Extract<Step, { step: "create_offer" }>;
    offerStep.body = built.offer;
    if (existing.length > 1) throw new ApiError(409, "ambiguous_sku", `SKU ${built.sku} already has ${existing.length} offers; resolve in Seller Hub`);
    if (existing.length === 1) {
      offerId = existing[0].offerId;
      offerStep.skipped = `offer ${offerId} already exists for this SKU; reused (not created again)`;
      if (existing[0].status === "PUBLISHED") r.warnings.push(`offer ${offerId} is already PUBLISHED on eBay (listing ${existing[0].listingId ?? "?"}); left as is`);
      if (existing[0].price?.value && existing[0].price.value !== built.price) {
        r.warnings.push(`existing offer price ${existing[0].price.value} differs from the approved ${built.price}; not changed (propose a reprice)`);
      }
    } else {
      offerId = await ebay.createOffer(built.offer);
      offerStep.offer_id = offerId;
    }
    r.offer_id = offerId;

    const result = { sku: built.sku, offer_id: offerId, payload_hash: hash, offer_reused: existing.length === 1, image_urls: imageUrls, published: false,
      price: built.price, title: built.title };
    await bestEffort(r, "ebay_listings link", () => deps.repo.linkListing(deps.environment, {
      sku: built.sku, offer_id: offerId!, listing_id: existing[0]?.listingId ?? null, card_id: card.id, title: built.title, price: built.price!,
      status: existing[0]?.status === "PUBLISHED" ? "published" : "unpublished" }));
    await bestEffort(r, "listing_events", () => deps.repo.logEvent(event(deps, row, "create", card.id, built.sku, offerId!, null, "succeeded", 200, null)));
    await deps.repo.finish(row.id, "succeeded", 200, result, null);
    r.result = result;
    r.outcome = "succeeded";
    return r;
  } catch (e) {
    const msg = errMsg(e);
    r.errors.push(msg);
    const result = { sku: plan.sku, offer_id: offerId ?? null, image_urls: imageUrls, published: false, offer_created: Boolean(offerId) };
    await bestEffort(r, "listing_events", () => deps.repo.logEvent(event(deps, row, "create", card.id, plan.sku, offerId ?? null, null, "failed", httpOf(e), msg)));
    await deps.repo.finish(row.id, "failed", httpOf(e), result, msg);
    r.result = result;
    return r;
  }
}

// ====================================================================== publish

export async function executePublish(deps: ExecutorDeps, actionId: number, opts: RunOptions = {}): Promise<ExecReport> {
  const execute = opts.execute === true;
  const row = await load(deps, actionId);
  const r = base(row, "publish", execute);
  if (row.action !== "publish") return refuse(r, `action ${row.id} is ${row.action}, not publish`);
  if (!row.card_id) return refuse(r, `action ${row.id} has no card_id`);

  if (execute && row.status === "succeeded") {
    return { ...r, outcome: "already_succeeded", result: row.result, published: true, warnings: ["already published: nothing sent again"] };
  }
  if (execute) {
    const why = gate(row, opts);
    if (why) return refuse(r, why);
  }

  const create = await deps.repo.succeededCreate(deps.environment, row.card_id);
  const offerId = typeof create?.result?.offer_id === "string" ? create.result.offer_id : null;
  if (!create || !offerId) return refuse(r, `card ${row.card_id} has no succeeded create with an offer id; run the create first`);
  if (create.id === row.id || (create.approval_ref?.trim() && create.approval_ref.trim() === row.approval_ref?.trim())) {
    return refuse(r, "publish needs its own approval: approval_ref must differ from the create's (a second OK from Johnny)");
  }
  const card = await deps.repo.card(row.user_id, row.card_id);
  if (!card) return refuse(r, `card ${row.card_id} not found for the action's owner`);
  if (card.category === "pc") return refuse(r, `card ${card.id} is personal collection (category pc): never published`);
  // The offer on eBay was built from the create's approved payload. If the card
  // (or photos / policies) changed since, publishing would put a listing live
  // that no longer matches what Johnny approved for this card.
  const h = approvalHash(create.params, (await rebuild(deps, row.user_id, card, create.params)).hash);
  r.approval_hash = h;
  if (h.stale) {
    if (execute) return refuse(r, staleMessage(h, create.id), STALE);
    r.warnings.push(`STALE APPROVAL: a real run would refuse (${STALE}): ${staleMessage(h, create.id)}`);
  }

  const sku = String(create.result?.sku ?? "");
  const price = String(create.result?.price ?? "");
  Object.assign(r, { sku, offer_id: offerId, title: create.result?.title as string | undefined, price: price || null });
  r.steps.push({ step: "publish_offer", method: "POST", path: `/sell/inventory/v1/offer/${offerId}/publish` });
  r.steps.push({ step: "persist", writes: [
    `ebay_listings (${deps.environment}, sku ${sku}) -> published, listing id`,
    `cards ${card.id}: status listed, list_channel ebay, list_price ${price || "?"}, listed_on today`,
    "listing_events: publish",
    `listing_actions ${row.id}: executing -> succeeded`,
  ] });
  if (!execute) {
    r.warnings.push("DRY RUN: nothing was published.");
    if (!r.approval.approved) r.warnings.push(r.approval.note);
    return r;
  }
  if (!deps.ebay?.publishOffer) throw new ApiError(500, "internal_error", "publish executor: no eBay client for a real run");

  if (row.status === "approved") {
    const claimed = await deps.repo.claim(row.id);
    if (!claimed) return refuse(r, `action ${row.id} could not be claimed (no longer approved)`);
  }
  try {
    const out = await deps.ebay.publishOffer(offerId);
    r.warnings.push(...out.warnings);
    r.listing_id = out.listingId;
    (r.steps[0] as Extract<Step, { step: "publish_offer" }>).listing_id = out.listingId;
    r.published = true;
    const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
    await bestEffort(r, "ebay_listings link", () => deps.repo.linkListing(deps.environment, {
      sku, offer_id: offerId, listing_id: out.listingId ?? null, card_id: card.id, title: String(create.result?.title ?? card.title), price, status: "published" }));
    if (price) await bestEffort(r, "cards listed", () => deps.repo.markCardListed(row.user_id, card.id, price, today));
    await bestEffort(r, "listing_events", () => deps.repo.logEvent(event(deps, row, "publish", card.id, sku, offerId, out.listingId ?? null, "succeeded", 200, null)));
    const result = { sku, offer_id: offerId, listing_id: out.listingId ?? null, create_action_id: create.id, published: true };
    await deps.repo.finish(row.id, "succeeded", 200, result, null);
    r.result = result;
    r.outcome = "succeeded";
    return r;
  } catch (e) {
    const msg = errMsg(e);
    r.errors.push(msg);
    await bestEffort(r, "listing_events", () => deps.repo.logEvent(event(deps, row, "publish", card.id, sku, offerId, null, "failed", httpOf(e), msg)));
    await deps.repo.finish(row.id, "failed", httpOf(e), { sku, offer_id: offerId, published: false }, msg);
    r.outcome = "failed";
    return r;
  }
}

// ---------------------------------------------------------------------- helpers

/** PUT inventory_item/{sku}: the SKU is the path, not part of the body. */
function withoutSku(item: InventoryItemPayload): Omit<InventoryItemPayload, "sku"> {
  const body: Partial<InventoryItemPayload> = { ...item };
  delete body.sku;
  return body as Omit<InventoryItemPayload, "sku">;
}

function event(deps: ExecutorDeps, row: ActionRow, action: "create" | "publish", cardId: number, sku: string, offerId: string | null,
  listingId: string | null, status: "succeeded" | "failed", http: number | null, error: string | null): ListingEvent {
  return {
    environment: deps.environment, action, action_id: row.id, card_id: cardId, offer_id: offerId, sku, listing_id: listingId,
    reason: row.reason, status, http_status: http, error, actor: deps.actor ?? "executor",
  };
}

/** Bookkeeping after eBay already changed: a failure is a warning, not a failed action. */
async function bestEffort(r: ExecReport, what: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    r.warnings.push(`${what} was not recorded: ${errMsg(e)}`);
  }
}

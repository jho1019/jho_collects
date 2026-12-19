import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCardListing, buildCardTitle, CARD_TITLE_MAX, type CardForListing } from "../card-listing/builder";
import {
  createPolicyOverrides, fulfillmentPolicyName, RAW_ENVELOPE_POLICY_ID, recommendedFulfillmentPolicy, SLABS_TRACKED_POLICY_ID,
} from "../card-listing/fulfillment";
import { listingPayloadHash } from "../card-listing/hash";
import { executeCreate, type ActionRow, type ExecutorDeps, type ExecutorRepo } from "../listing-actions/create-executor";
import { proposeActions } from "../listing-actions/propose";
import { supabaseActionsRepo } from "../listing-actions/supabase-repo";
import { fakeSupabase, type Row } from "./fake-supabase";
import { CARD_113, IMAGES_113 } from "./fixtures/card-113";
import { CARD_44, CARD_66, CARD_74, imagesFor } from "./fixtures/shortlist-cards";

// Shipping policy choice on card creates (params.fulfillment_policy_id) and
// listing titles. No network: global fetch throws if called.

const OWNER = "aaaaaaaa-0000-0000-0000-00000000000a";
const BATCH = "11111111-1111-4111-8111-111111111111";
const RAW = RAW_ENVELOPE_POLICY_ID;
const SLABS = SLABS_TRACKED_POLICY_ID;
const POLICIES = { fulfillmentPolicyId: SLABS, paymentPolicyId: "222", returnPolicyId: "333", merchantLocationKey: "home" };
const CONFIG = { fulfillment_policy_id: SLABS, payment_policy_id: "222", return_policy_id: "333", merchant_location_key: "home" };
const NM = "near mint or better";

afterEach(() => vi.restoreAllMocks());
const noFetch = () => vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no network"); });

const card = (o: Partial<CardForListing>): CardForListing => ({ ...CARD_44, ...o });

// ===================================================================== titles

describe("buildCardTitle — year dedupe", () => {
  it("drops the year when the set name already starts with it as a whole token", () => {
    expect(buildCardTitle(card({ parallel: null }))).toBe("2023-24 Donruss Optic #8 Victor Wembanyama");
    expect(buildCardTitle(card({ set_name: "2023 Topps", parallel: null }))).toBe("2023 Topps #8 Victor Wembanyama");
    expect(buildCardTitle(card({ set_name: "2023/24 Hoops", parallel: null }))).toBe("2023/24 Hoops #8 Victor Wembanyama");
    expect(buildCardTitle(card({ set_name: "2023", parallel: null }))).toBe("2023 #8 Victor Wembanyama");
  });

  it("keeps the year when it is not a whole-token prefix of the set", () => {
    expect(buildCardTitle(card({ year: "202", set_name: "2023 Topps", parallel: null }))).toBe("202 2023 Topps #8 Victor Wembanyama");
    expect(buildCardTitle(card({ year: "2023", set_name: "20234 Topps", parallel: null }))).toBe("2023 20234 Topps #8 Victor Wembanyama");
    expect(buildCardTitle(card({ year: "2024", set_name: "2023-24 Prizm", parallel: null }))).toBe("2024 2023-24 Prizm #8 Victor Wembanyama");
    expect(buildCardTitle(card({ set_name: "Donruss Optic", parallel: null }))).toBe("2023 Donruss Optic #8 Victor Wembanyama");
    expect(buildCardTitle(CARD_113)).toBe("1998 Bowman Chrome #1 Peyton Manning PSA 10");
  });

  it("card 44", () => {
    const t = buildCardTitle(CARD_44);
    expect(t).toBe("2023-24 Donruss Optic #8 Victor Wembanyama Express Lane Holo");
    expect(t.length).toBe(60);
  });
});

describe("buildCardTitle — 80-char trimming", () => {
  it("card 66: drops the parallel, keeps the full set name", () => {
    const t = buildCardTitle(CARD_66);
    expect(t).toBe("2024-25 Bowman's Best University #BM-1 Cooper Flagg");
    expect(t.length).toBeLessThanOrEqual(CARD_TITLE_MAX);
  });

  it("card 74: drops the parallel, then shortens the set at a word boundary (no dangling '/')", () => {
    const t = buildCardTitle(CARD_74);
    expect(t).toBe("2024 Topps Now Olympic #26c LeBron James / Steph Curry / Kevin Durant");
    expect(t.length).toBeLessThanOrEqual(CARD_TITLE_MAX);
  });

  it("keeps grader + grade and never cuts mid-word; the year returns if the set is dropped entirely", () => {
    const slab = card({ grader: "PSA", grade: "10", set_name: "2023-24 Supercalifragilisticexpialidociousextraordinarilylongsetname" });
    const t = buildCardTitle(slab);
    expect(t).toBe("2023-24 #8 Victor Wembanyama PSA 10");
    const gone = buildCardTitle(card({ set_name: "Supercalifragilisticexpialidociousextraordinarilylongsetnamexxxxxxxxxxx", grader: "PSA", grade: "9" }));
    expect(gone).toBe("2023 #8 Victor Wembanyama PSA 9");
    for (const x of [t, gone]) {
      expect(x.length).toBeLessThanOrEqual(CARD_TITLE_MAX);
      expect(x).not.toMatch(/[\s/,;:&+-]$/);
    }
  });
});

// ============================================================ fulfillment rule

describe("fulfillment rule + Raw - Envelope guard", () => {
  const build = (c: CardForListing, price: string, fulfillmentPolicyId: string) => buildCardListing({
    card: c, images: imagesFor(c.id), price, policies: { ...POLICIES, fulfillmentPolicyId }, marketplaceId: "EBAY_US", cardCondition: NM,
  });

  it("recommends Raw - Envelope only for raw cards at $20.00 or less (advisory)", () => {
    expect(recommendedFulfillmentPolicy({ graded: false, price: "19.99" })).toBe(RAW);
    expect(recommendedFulfillmentPolicy({ graded: false, price: "20.00" })).toBe(RAW);
    expect(recommendedFulfillmentPolicy({ graded: false, price: "20.01" })).toBe(SLABS);
    expect(recommendedFulfillmentPolicy({ graded: true, price: "5.00" })).toBe(SLABS);
    expect([fulfillmentPolicyName(RAW), fulfillmentPolicyName(SLABS), fulfillmentPolicyName("123")]).toEqual(["Raw - Envelope", "Slabs - Tracked", null]);
  });

  it("Raw - Envelope on a raw card at <= $20 is fine", () => {
    for (const price of ["19.99", "20.00"]) {
      const l = build(CARD_44, price, RAW);
      expect(l.errors).toEqual([]);
      expect(l.offer.listingPolicies.fulfillmentPolicyId).toBe(RAW);
      expect(l.warnings.join()).not.toMatch(/shipping rule/);
    }
  });

  it("Raw - Envelope on a card over $20 or a graded card blocks execution", () => {
    const over = build(CARD_44, "20.01", RAW);
    expect(over.ok).toBe(false);
    expect(over.errors.map((e) => e.code)).toEqual(["fulfillment_policy_mismatch"]);
    expect(over.errors[0].message).toMatch(/\$20\.01/);
    const graded = buildCardListing({ card: CARD_113, images: IMAGES_113, price: "5.00", policies: { ...POLICIES, fulfillmentPolicyId: RAW }, marketplaceId: "EBAY_US" });
    expect(graded.errors.map((e) => e.code)).toEqual(["fulfillment_policy_mismatch"]);
    expect(graded.errors[0].message).toMatch(/graded/);
  });

  it("never switches the policy: a mismatch with the rule is only a warning", () => {
    const l = build(CARD_44, "19.99", SLABS);
    expect(l.ok).toBe(true);
    expect(l.offer.listingPolicies.fulfillmentPolicyId).toBe(SLABS);
    expect(l.warnings.join()).toMatch(new RegExp(`suggests ${RAW} "Raw - Envelope", not ${SLABS} "Slabs - Tracked"; not applied automatically`));
    // Unknown policy ids get no suggestion.
    expect(build(CARD_44, "19.99", "111").warnings.join()).not.toMatch(/shipping rule/);
  });

  it("createPolicyOverrides reads only an explicit params.fulfillment_policy_id", () => {
    expect(createPolicyOverrides({ price: "1.00" })).toEqual({});
    expect(createPolicyOverrides({ fulfillment_policy_id: RAW })).toEqual({ fulfillmentPolicyId: RAW });
    expect(createPolicyOverrides({ fulfillment_policy_id: 5 })).toEqual({});
  });
});

// ========================================================== propose + execute

function proposeSetup() {
  const tables: Record<string, Row[]> = {
    ebay_listings: [],
    cards: [{ ...CARD_44, user_id: OWNER }, { ...CARD_113, user_id: OWNER }],
    card_primary_images: [...imagesFor(44), ...IMAGES_113].map((i) => ({ ...i, user_id: OWNER })),
    ebay_config: Object.entries(CONFIG).map(([key, value]) => ({ environment: "production", key, value })),
    listing_actions: [],
  };
  const f = fakeSupabase(tables);
  const fetchSpy = noFetch();
  const deps = { environment: "production" as const, repo: supabaseActionsRepo(f.db, { OWNER_USER_ID: OWNER }), proposer: "bowser",
    newBatchId: () => BATCH, now: () => new Date("2026-12-19T12:00:00Z") };
  return { f, fetchSpy, deps };
}

type Created = { status: "created"; id: number; preview_text: string; preview: { flags: string[]; create: { policies: unknown[]; payload_hash: string } } };

describe("propose — params.fulfillment_policy_id", () => {
  it("validates: a non-empty eBay id string only", async () => {
    const { f, deps } = proposeSetup();
    const bad: unknown[] = ["", "   ", 281678430016, null, true, "a/b", "a?b=1", "x".repeat(65), { id: RAW }];
    const out = await proposeActions(deps, { actions: bad.map((v) => ({ action: "create", card_id: 44, reason: "r", params: { price: "19.99", card_condition: NM, fulfillment_policy_id: v } })) });
    expect(out.results.map((r) => (r.status === "invalid" ? r.error.code : r.status))).toEqual(bad.map(() => "invalid_params"));
    expect(f.tables.listing_actions).toHaveLength(0);
    const pub = await proposeActions(deps, { actions: [{ action: "publish", card_id: 44, reason: "r", params: { fulfillment_policy_id: RAW } }] });
    expect(pub.results[0]).toMatchObject({ status: "invalid", error: { code: "invalid_params" } });
  });

  it("stores the trimmed override, resolves it as the request source and shows its name in the preview", async () => {
    const { f, fetchSpy, deps } = proposeSetup();
    const out = await proposeActions(deps, { actions: [
      { action: "create", card_id: 44, reason: "r", params: { price: "19.99", card_condition: NM, fulfillment_policy_id: ` ${RAW} ` } },
    ] });
    const res = out.results[0] as unknown as Created;
    expect(res.status).toBe("created");
    expect(f.tables.listing_actions[0].params).toMatchObject({ price: "19.99", card_condition: NM, fulfillment_policy_id: RAW });
    expect(res.preview.create.policies[0]).toEqual({ name: "fulfillment", id: RAW, source: "request", label: "Raw - Envelope" });
    expect(res.preview_text).toContain(`fulfillment: ${RAW} "Raw - Envelope" (from request: params.fulfillment_policy_id)`);
    expect(res.preview_text).not.toContain("Blocks execution");
    expect(res.preview_text).not.toMatch(/shipping rule/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("without an override: config policy as before, rule suggestion as a warning only", async () => {
    const { f, deps } = proposeSetup();
    const out = await proposeActions(deps, { actions: [{ action: "create", card_id: 44, reason: "r", params: { price: "19.99", card_condition: NM } }] });
    const res = out.results[0] as unknown as Created;
    expect(f.tables.listing_actions[0].params).not.toHaveProperty("fulfillment_policy_id");
    expect(res.preview_text).toContain(`fulfillment: ${SLABS} "Slabs - Tracked" (from config)`);
    expect(res.preview_text).toMatch(/Warnings:[\s\S]*shipping rule .* suggests 281678430016 "Raw - Envelope"/);
    expect(res.preview.flags).not.toContain("fulfillment_policy_mismatch");
  });

  it("the payload hash covers the override", async () => {
    const hashOf = async (params: Record<string, unknown>) => {
      const { deps } = proposeSetup();
      const out = await proposeActions(deps, { actions: [{ action: "create", card_id: 44, reason: "r", params: { price: "19.99", card_condition: NM, ...params } }] });
      return (out.results[0] as unknown as Created).preview.create.payload_hash;
    };
    const none = await hashOf({});
    const slabs = await hashOf({ fulfillment_policy_id: SLABS });
    const raw = await hashOf({ fulfillment_policy_id: RAW });
    expect(raw).not.toBe(none);
    expect(slabs).toBe(none); // same resolved policy (config is Slabs - Tracked) = same payload
  });

  it("Raw - Envelope on a graded card or over $20: proposal is made but flagged; preview shows it blocks execution", async () => {
    const { deps } = proposeSetup();
    const out = await proposeActions(deps, { actions: [
      { action: "create", card_id: 113, reason: "r", params: { price: "5.00", fulfillment_policy_id: RAW } },
      { action: "create", card_id: 44, reason: "r", params: { price: "25.00", card_condition: NM, fulfillment_policy_id: RAW } },
    ] });
    for (const r of out.results as unknown as Created[]) {
      expect(r.status).toBe("created");
      expect(r.preview.flags).toContain("fulfillment_policy_mismatch");
      expect(r.preview_text).toMatch(/Blocks execution:\n {2}- \[fulfillment_policy_mismatch\]/);
    }
  });
});

describe("executor rebuild uses the approved override", () => {
  function execSetup(params: Record<string, unknown>, cardRow: CardForListing = CARD_44) {
    const row: ActionRow = { id: 7, user_id: OWNER, environment: "production", action: "create", card_id: cardRow.id, sku: null, params,
      reason: "r", status: "approved", approved_by: "johnny", approval_ref: "msg-1", result: null };
    const finished: string[] = [];
    const repo: ExecutorRepo = {
      action: async () => row,
      card: async () => ({ ...cardRow }),
      primaryImages: async () => (cardRow.id === 113 ? IMAGES_113 : imagesFor(cardRow.id)),
      config: async () => CONFIG,
      cardIdForSku: async () => null,
      claim: async () => { row.status = "executing"; return row; },
      finish: async (_id, status) => { row.status = status; finished.push(status); },
      uploadedImages: async () => [],
      saveUploadedImage: async () => undefined,
      setCardSkuIfNull: async () => undefined,
      linkListing: async () => undefined,
      logEvent: async () => undefined,
      succeededCreate: async () => null,
      markCardListed: async () => undefined,
    };
    let n = 0;
    const ebay = {
      uploadImage: vi.fn(async () => ({ imageUrl: `https://i.ebayimg.com/${++n}.jpg`, expiresAt: null })),
      putInventoryItem: vi.fn(async () => undefined),
      getOffersBySku: vi.fn(async () => []),
      createOffer: vi.fn(async () => "9001"),
    };
    const deps: ExecutorDeps = { environment: "production", marketplaceId: "EBAY_US", env: {}, repo, ebay,
      imageBytes: vi.fn(async () => new Uint8Array([1])), now: () => new Date("2026-12-19T12:00:00Z") };
    return { deps, ebay, finished };
  }

  async function proposedParams(params: Record<string, unknown>, cardId = 44) {
    const { f, deps } = proposeSetup();
    await proposeActions(deps, { actions: [{ action: "create", card_id: cardId, reason: "r", params }] });
    return f.tables.listing_actions[0].params as Record<string, unknown>;
  }

  it("dry run: same hash as the proposal (not stale) and the offer carries the override", async () => {
    const params = await proposedParams({ price: "19.99", card_condition: NM, fulfillment_policy_id: RAW });
    const { deps, ebay } = execSetup(params);
    const r = await executeCreate(deps, 7);
    expect(r.approval_hash).toEqual({ approved: params.payload_hash, current: params.payload_hash, stale: false });
    expect(r.errors).toEqual([]);
    expect(r.steps.find((s) => s.step === "create_offer")).toMatchObject({ body: { listingPolicies: { fulfillmentPolicyId: RAW } } });
    expect(ebay.createOffer).not.toHaveBeenCalled();
  });

  it("real run creates the UNPUBLISHED offer with the approved fulfillment policy", async () => {
    const params = await proposedParams({ price: "19.99", card_condition: NM, fulfillment_policy_id: RAW });
    const { deps, ebay, finished } = execSetup(params);
    const r = await executeCreate(deps, 7, { execute: true });
    expect(r.outcome).toBe("succeeded");
    expect(ebay.createOffer).toHaveBeenCalledTimes(1);
    expect(ebay.createOffer.mock.calls[0]).toEqual([expect.objectContaining({ listingPolicies: expect.objectContaining({ fulfillmentPolicyId: RAW }) })]);
    expect(r.published).toBe(false);
    expect(finished).toEqual(["succeeded"]);
  });

  it("a different override than the approved one is stale_approval (hash covers it)", async () => {
    const params = await proposedParams({ price: "19.99", card_condition: NM, fulfillment_policy_id: RAW });
    // Rebuilding without the override (config Slabs - Tracked) gives a different payload.
    const { deps, ebay } = execSetup({ ...params, fulfillment_policy_id: undefined });
    const r = await executeCreate(deps, 7, { execute: true });
    expect(r).toMatchObject({ outcome: "refused", refused_code: "stale_approval" });
    expect(ebay.createOffer).not.toHaveBeenCalled();
    // And vice versa: approved with the config policy, rebuilt with an override.
    const plain = await proposedParams({ price: "19.99", card_condition: NM });
    const other = execSetup({ ...plain, fulfillment_policy_id: RAW });
    expect(await executeCreate(other.deps, 7, { execute: true })).toMatchObject({ outcome: "refused", refused_code: "stale_approval" });
    // Sanity: the hashes really differ by policy only.
    const b = (fulfillmentPolicyId: string) => listingPayloadHash(buildCardListing({ card: CARD_44, images: imagesFor(44), price: "19.99",
      policies: { ...POLICIES, fulfillmentPolicyId }, marketplaceId: "EBAY_US", cardCondition: NM }));
    expect(b(RAW)).toBe(params.payload_hash);
    expect(b(SLABS)).toBe(plain.payload_hash);
  });

  it("refuses Raw - Envelope on a graded card even when approved and not stale", async () => {
    const params = await proposedParams({ price: "5.00", fulfillment_policy_id: RAW }, 113);
    const { deps, ebay } = execSetup(params, CARD_113);
    const r = await executeCreate(deps, 7, { execute: true });
    expect(r.approval_hash?.stale).toBe(false);
    expect(r.outcome).toBe("refused");
    expect(r.errors.join()).toMatch(/fulfillment_policy_mismatch/);
    expect(ebay.uploadImage).not.toHaveBeenCalled();
    expect(ebay.createOffer).not.toHaveBeenCalled();
  });

  it("no override: unchanged behaviour (config policy)", async () => {
    const params = await proposedParams({ price: "19.99", card_condition: NM });
    const { deps } = execSetup(params);
    const r = await executeCreate(deps, 7);
    expect(r.approval_hash?.stale).toBe(false);
    expect(r.steps.find((s) => s.step === "create_offer")).toMatchObject({ body: { listingPolicies: { fulfillmentPolicyId: SLABS } } });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalOf, executeCreate, executePublish, type ActionRow, type ExecutorDeps, type ExecutorRepo, type ListingEvent, type StoredImage } from "../listing-actions/create-executor";
import type { Offer } from "../offers";
import { buildCardListing, type PrimaryImageRow } from "../card-listing/builder";
import { canonicalJson, listingPayloadHash } from "../card-listing/hash";
import { CARD_113, IMAGES_113, POLICIES, SHA } from "./fixtures/card-113";

// The executor against an in-memory repo and a mocked eBay client. Global
// fetch must never be called: every eBay call goes through `ebay`.

// TEST PRICE — a placeholder, NOT the real listing price for card 113.
const TEST_PRICE = "1.23";
const OWNER = "aaaaaaaa-0000-0000-0000-00000000000a";
/** What propose.ts stores in params.payload_hash for card 113 at TEST_PRICE with CONFIG's policies. */
const HASH_113 = listingPayloadHash(buildCardListing({ card: CARD_113, images: IMAGES_113, price: TEST_PRICE, policies: POLICIES, marketplaceId: "EBAY_US" }));
const CONFIG = { fulfillment_policy_id: "111", payment_policy_id: "222", return_policy_id: "333", merchant_location_key: "home" };

function action(o: Partial<ActionRow>): ActionRow {
  return {
    id: 7, user_id: OWNER, environment: "production", action: "create", card_id: 113, sku: null,
    params: { price: TEST_PRICE, payload_hash: HASH_113 }, reason: "list the Manning", status: "proposed", approved_by: null, approval_ref: null, result: null, ...o,
  };
}
const approved = (o: Partial<ActionRow> = {}) => action({ status: "approved", approved_by: "johnny", approval_ref: "msg-1", ...o });

function memRepo(actions: ActionRow[], config: Record<string, string> = CONFIG) {
  const card = { ...CARD_113 };
  const state = {
    actions, card, config, primary: [...IMAGES_113] as PrimaryImageRow[], images: [] as StoredImage[], events: [] as ListingEvent[], links: [] as unknown[],
    finished: [] as { id: number; status: string; result: Record<string, unknown>; error: string | null }[], claims: [] as number[],
    writes: [] as string[],
  };
  const repo: ExecutorRepo = {
    action: async (id) => state.actions.find((a) => a.id === id) ?? null,
    card: async (owner, id) => (owner === OWNER && id === card.id ? card : null),
    primaryImages: async () => state.primary,
    config: async () => state.config,
    cardIdForSku: async (_o, sku) => (card.sku === sku ? card.id : null),
    claim: async (id) => {
      state.claims.push(id);
      const a = state.actions.find((x) => x.id === id && x.status === "approved");
      if (!a) return null;
      a.status = "executing";
      return a;
    },
    finish: async (id, status, _h, result, error) => {
      const a = state.actions.find((x) => x.id === id)!;
      if (a.status !== "executing") throw new Error("not executing");
      a.status = status;
      a.result = result;
      state.finished.push({ id, status, result, error });
    },
    uploadedImages: async () => state.images,
    saveUploadedImage: async (_e, _c, _a, img) => { state.images.push(img); state.writes.push("ebay_listing_images"); },
    setCardSkuIfNull: async (_o, _c, sku) => { if (card.sku === null) card.sku = sku; state.writes.push("cards.sku"); },
    linkListing: async (_e, l) => { state.links.push(l); state.writes.push("ebay_listings"); },
    logEvent: async (e) => { state.events.push(e); state.writes.push("listing_events"); },
    succeededCreate: async (_e, cardId) => state.actions.filter((a) => a.action === "create" && a.card_id === cardId && a.status === "succeeded").at(-1) ?? null,
    markCardListed: async () => { state.writes.push("cards.listed"); },
  };
  return { repo, state };
}

function mockEbay(existingOffers: Offer[] = []) {
  const offers = [...existingOffers];
  let n = 0;
  const ebay = {
    uploadImage: vi.fn(async () => ({ imageUrl: `https://i.ebayimg.com/images/${++n}.jpg`, expiresAt: "2027-12-01T00:00:00Z" })),
    putInventoryItem: vi.fn(async () => undefined),
    getOffersBySku: vi.fn(async (sku: string) => offers.filter((o) => o.sku === sku)),
    createOffer: vi.fn(async (o: { sku: string }) => {
      const id = String(9000 + offers.length);
      offers.push({ offerId: id, sku: o.sku, marketplaceId: "EBAY_US", status: "UNPUBLISHED", price: { value: TEST_PRICE, currency: "USD" } });
      return id;
    }),
    publishOffer: vi.fn(async () => ({ listingId: "236999", warnings: [] })),
  };
  return ebay;
}

function deps(repo: ExecutorRepo, ebay?: ReturnType<typeof mockEbay>): ExecutorDeps {
  return {
    environment: "production", marketplaceId: "EBAY_US", env: {}, repo,
    ebay, imageBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    now: () => new Date("2026-12-14T12:00:00Z"),
  };
}

const ebayCalls = (e: ReturnType<typeof mockEbay>) =>
  Object.values(e).reduce((n, f) => n + (f as ReturnType<typeof vi.fn>).mock.calls.length, 0);

let fetchSpy: ReturnType<typeof vi.spyOn>;
afterEach(() => vi.restoreAllMocks());
const noFetch = () => { fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no network"); }); };

describe("executeCreate — dry run (default)", () => {
  it("returns the exact payloads with zero eBay calls and zero writes, on a merely proposed row", async () => {
    noFetch();
    const { repo, state } = memRepo([action({})]);
    const ebay = mockEbay();
    const d = deps(repo, ebay);
    const r = await executeCreate(d, 7);
    expect(r.mode).toBe("dry_run");
    expect(r.outcome).toBe("dry_run");
    expect(r.approval).toMatchObject({ status: "proposed", approved: false });
    expect(r.warnings.join("\n")).toMatch(/NOT APPROVED/);
    expect(r.errors).toEqual([]);
    expect(r.steps.map((s) => s.step)).toEqual(["upload_image", "upload_image", "put_inventory_item", "get_offers_by_sku", "create_offer", "persist"]);
    expect(r.steps[0]).toMatchObject({ side: "front", bucket: "card-images", path: "u/cards/113/front/f.jpg" });
    expect(r.steps[1]).toMatchObject({ side: "back" });
    expect(r.steps[2]).toMatchObject({ method: "PUT", path: "/sell/inventory/v1/inventory_item/card-113",
      body: { product: { title: "1998 Bowman Chrome #1 Peyton Manning PSA 10" }, condition: "LIKE_NEW" } });
    expect(r.steps[2]).not.toHaveProperty("body.sku");
    expect(r.steps[4]).toMatchObject({ method: "POST", path: "/sell/inventory/v1/offer",
      body: { sku: "card-113", pricingSummary: { price: { value: "1.23" } }, listingPolicies: { fulfillmentPolicyId: "111" }, merchantLocationKey: "home" } });
    expect(r.published).toBe(false);
    expect(ebayCalls(ebay)).toBe(0);
    expect(d.imageBytes).not.toHaveBeenCalled();
    expect(state.claims).toEqual([]);
    expect(state.writes).toEqual([]);
    expect(state.card.sku).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("reports missing config as an error, still without calls", async () => {
    const { repo } = memRepo([action({})], { payment_policy_id: "222" });
    const ebay = mockEbay();
    const r = await executeCreate(deps(repo, ebay), 7);
    expect(r.errors.join()).toMatch(/missing eBay listing config: fulfillment, return, location/);
    expect(ebayCalls(ebay)).toBe(0);
  });
});

describe("executeCreate — real run", () => {
  it("refuses an unapproved row, and an approval not by johnny or without a ref", async () => {
    for (const row of [
      action({}),
      action({ status: "approved", approved_by: "bowser", approval_ref: "x" }),
      action({ status: "approved", approved_by: "johnny", approval_ref: " " }),
      action({ status: "rejected" }),
      action({ status: "cancelled" }),
    ]) {
      const { repo, state } = memRepo([row]);
      const ebay = mockEbay();
      const r = await executeCreate(deps(repo, ebay), 7, { execute: true });
      expect(r.outcome).toBe("refused");
      expect(ebayCalls(ebay)).toBe(0);
      expect(state.claims).toEqual([]);
      expect(state.writes).toEqual([]);
    }
  });

  it("refuses a non-create row", async () => {
    const { repo } = memRepo([approved({ action: "publish" })]);
    const r = await executeCreate(deps(repo, mockEbay()), 7, { execute: true });
    expect(r).toMatchObject({ outcome: "refused", refused: expect.stringMatching(/not create/) });
  });

  it("refuses before claiming when the listing cannot be built (missing config)", async () => {
    const { repo, state } = memRepo([approved()], {});
    const ebay = mockEbay();
    const r = await executeCreate(deps(repo, ebay), 7, { execute: true });
    expect(r.outcome).toBe("refused");
    expect(state.claims).toEqual([]);
    expect(ebayCalls(ebay)).toBe(0);
  });

  it("uploads front then back, PUTs the item, creates ONE offer and stops UNPUBLISHED", async () => {
    noFetch();
    const { repo, state } = memRepo([approved()]);
    const ebay = mockEbay();
    const d = deps(repo, ebay);
    const r = await executeCreate(d, 7, { execute: true });
    expect(r.outcome).toBe("succeeded");
    expect(r.published).toBe(false);
    expect(ebay.publishOffer).not.toHaveBeenCalled();
    expect((d.imageBytes as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[0] as { side: string }).side)).toEqual(["front", "back"]);
    expect(ebay.uploadImage).toHaveBeenCalledTimes(2);
    expect(ebay.putInventoryItem).toHaveBeenCalledWith("card-113", expect.objectContaining({
      product: expect.objectContaining({ imageUrls: ["https://i.ebayimg.com/images/1.jpg", "https://i.ebayimg.com/images/2.jpg"] }) }));
    expect(ebay.createOffer).toHaveBeenCalledTimes(1);
    expect(r.offer_id).toBe("9000");
    expect(state.card.sku).toBe("card-113");
    expect(state.actions[0].status).toBe("succeeded");
    expect(state.finished[0].result).toMatchObject({ sku: "card-113", offer_id: "9000", published: false, offer_reused: false });
    expect(state.events).toEqual([expect.objectContaining({ action: "create", action_id: 7, card_id: 113, status: "succeeded", offer_id: "9000" })]);
    expect(state.links).toEqual([expect.objectContaining({ sku: "card-113", offer_id: "9000", status: "unpublished", card_id: 113 })]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("is idempotent: re-running a succeeded create sends nothing; a re-proposed create reuses the offer and uploads", async () => {
    const { repo, state } = memRepo([approved()]);
    const ebay = mockEbay();
    await executeCreate(deps(repo, ebay), 7, { execute: true });
    expect(ebay.createOffer).toHaveBeenCalledTimes(1);
    const before = ebayCalls(ebay);

    const again = await executeCreate(deps(repo, ebay), 7, { execute: true });
    expect(again.outcome).toBe("already_succeeded");
    expect(ebayCalls(ebay)).toBe(before);

    // A second approved create for the same card (e.g. after a failure): no new offer, no new upload.
    state.actions.push(approved({ id: 8, approval_ref: "msg-2" }));
    const second = await executeCreate(deps(repo, ebay), 8, { execute: true });
    expect(second.outcome).toBe("succeeded");
    expect(ebay.createOffer).toHaveBeenCalledTimes(1);
    expect(ebay.uploadImage).toHaveBeenCalledTimes(2);
    expect(ebay.putInventoryItem).toHaveBeenCalledTimes(2); // create-or-replace: safe to repeat
    expect(second.offer_id).toBe("9000");
    expect(state.finished[1].result).toMatchObject({ offer_reused: true });
  });

  it("resumes a row left executing only with resume", async () => {
    const { repo } = memRepo([approved({ status: "executing" })]);
    const ebay = mockEbay();
    expect((await executeCreate(deps(repo, ebay), 7, { execute: true })).outcome).toBe("refused");
    expect(ebayCalls(ebay)).toBe(0);
    const r = await executeCreate(deps(repo, ebay), 7, { execute: true, resume: true });
    expect(r.outcome).toBe("succeeded");
  });

  it("records a failure (failed, listing_events failed) and never publishes", async () => {
    const { repo, state } = memRepo([approved()]);
    const ebay = mockEbay();
    ebay.createOffer.mockRejectedValueOnce(new Error("eBay said no"));
    const r = await executeCreate(deps(repo, ebay), 7, { execute: true });
    expect(r.outcome).toBe("failed");
    expect(state.actions[0].status).toBe("failed");
    expect(state.finished[0].error).toMatch(/eBay said no/);
    expect(state.events[0]).toMatchObject({ status: "failed", action: "create" });
    expect(ebay.publishOffer).not.toHaveBeenCalled();
  });
});

describe("executePublish", () => {
  async function created() {
    const m = memRepo([approved()]);
    const ebay = mockEbay();
    await executeCreate(deps(m.repo, ebay), 7, { execute: true });
    ebay.publishOffer.mockClear();
    return { ...m, ebay };
  }

  it("refuses without its own second approval", async () => {
    const { repo, state, ebay } = await created();
    // No publish row approved: proposed only.
    state.actions.push(action({ id: 20, action: "publish", params: {} }));
    expect((await executePublish(deps(repo, ebay), 20, { execute: true })).outcome).toBe("refused");
    // Approved, but reusing the create's approval_ref: not a second OK.
    state.actions.push(approved({ id: 21, action: "publish", params: {}, approval_ref: "msg-1" }));
    const same = await executePublish(deps(repo, ebay), 21, { execute: true });
    expect(same).toMatchObject({ outcome: "refused", refused: expect.stringMatching(/its own approval/) });
    // Approved by someone else.
    state.actions.push(action({ id: 22, action: "publish", params: {}, status: "approved", approved_by: "bowser", approval_ref: "x" }));
    expect((await executePublish(deps(repo, ebay), 22, { execute: true })).outcome).toBe("refused");
    expect(ebay.publishOffer).not.toHaveBeenCalled();
  });

  it("refuses when no create has succeeded for the card", async () => {
    const { repo } = memRepo([approved({ id: 30, action: "publish", params: {}, approval_ref: "msg-9" })]);
    const ebay = mockEbay();
    const r = await executePublish(deps(repo, ebay), 30, { execute: true });
    expect(r).toMatchObject({ outcome: "refused", refused: expect.stringMatching(/no succeeded create/) });
    expect(ebay.publishOffer).not.toHaveBeenCalled();
  });

  it("dry-runs by default, then publishes with a separate approval", async () => {
    const { repo, state, ebay } = await created();
    state.actions.push(approved({ id: 40, action: "publish", params: {}, approval_ref: "msg-2" }));
    const dry = await executePublish(deps(repo, ebay), 40);
    expect(dry.outcome).toBe("dry_run");
    expect(dry.steps[0]).toMatchObject({ step: "publish_offer", path: "/sell/inventory/v1/offer/9000/publish" });
    expect(ebay.publishOffer).not.toHaveBeenCalled();

    const r = await executePublish(deps(repo, ebay), 40, { execute: true });
    expect(r).toMatchObject({ outcome: "succeeded", published: true, listing_id: "236999" });
    expect(ebay.publishOffer).toHaveBeenCalledWith("9000");
    expect(state.writes).toContain("cards.listed");
    expect((await executePublish(deps(repo, ebay), 40, { execute: true })).outcome).toBe("already_succeeded");
    expect(ebay.publishOffer).toHaveBeenCalledTimes(1);
  });
});

describe("stale approvals (params.payload_hash)", () => {
  const edits: [string, (s: ReturnType<typeof memRepo>["state"]) => void][] = [
    ["title (player changed)", (s) => { s.card.player = "Peyton Manning Jr"; }],
    ["title (set changed)", (s) => { s.card.set_name = "Bowman"; }],
    ["grade", (s) => { s.card.grade = "9"; }],
    ["front photo replaced (different sha256)", (s) => { s.primary = s.primary.map((i) => (i.side === "front" ? { ...i, sha256: SHA("c") } : i)); }],
    ["policy changed", (s) => { s.config = { ...s.config, fulfillment_policy_id: "999" }; }],
  ];

  it("hashes canonical JSON: key order does not matter, image URLs are excluded", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 0 }], c: undefined } })).toBe('{"a":{"d":[2,{"x":0,"y":1}]},"b":1}');
    const l = buildCardListing({ card: CARD_113, images: IMAGES_113, price: TEST_PRICE, policies: POLICIES, marketplaceId: "EBAY_US" });
    const uploaded = buildCardListing({ card: CARD_113, images: IMAGES_113, price: TEST_PRICE, policies: POLICIES, marketplaceId: "EBAY_US",
      imageUrls: ["https://i.ebayimg.com/1.jpg", "https://i.ebayimg.com/2.jpg"] });
    expect(listingPayloadHash(uploaded)).toBe(listingPayloadHash(l));
    expect(listingPayloadHash({ ...l, offer: { ...l.offer, pricingSummary: { price: { value: "1.24", currency: "USD" } } } })).not.toBe(listingPayloadHash(l));
  });

  it("an unchanged card is not stale: dry run reports stale false and a real run succeeds", async () => {
    const { repo } = memRepo([approved()]);
    const dry = await executeCreate(deps(repo, mockEbay()), 7);
    expect(dry.approval_hash).toEqual({ approved: HASH_113, current: HASH_113, stale: false });
    const r = await executeCreate(deps(repo, mockEbay()), 7, { execute: true });
    expect(r.outcome).toBe("succeeded");
    expect(r.result).toMatchObject({ payload_hash: HASH_113 });
  });

  it("re-uploading the same photo bytes (new path, same sha256) is not stale", async () => {
    const { repo, state } = memRepo([approved()]);
    state.primary = state.primary.map((i) => ({ ...i, listing_path: `${i.listing_path}.v2` }));
    expect((await executeCreate(deps(repo, mockEbay()), 7)).approval_hash?.stale).toBe(false);
  });

  for (const [what, edit] of edits) {
    it(`edited after approval — ${what}: dry run reports stale, a real run refuses with stale_approval and sends nothing`, async () => {
      const { repo, state } = memRepo([approved()]);
      edit(state);
      const ebay = mockEbay();
      const dry = await executeCreate(deps(repo, ebay), 7);
      expect(dry.outcome).toBe("dry_run");
      expect(dry.approval_hash).toMatchObject({ approved: HASH_113, stale: true });
      expect(dry.approval_hash?.current).not.toBe(HASH_113);
      expect(dry.warnings.join("\n")).toMatch(/STALE APPROVAL.*stale_approval/);
      const r = await executeCreate(deps(repo, ebay), 7, { execute: true });
      expect(r).toMatchObject({ outcome: "refused", refused_code: "stale_approval", refused: expect.stringMatching(/Cancel action 7 and propose again/) });
      expect(ebayCalls(ebay)).toBe(0);
      expect(state.claims).toEqual([]);
      expect(state.writes).toEqual([]);
    });
  }

  it("a create with no stored hash (proposed before hashing) is refused as stale_approval", async () => {
    const { repo } = memRepo([approved({ params: { price: TEST_PRICE } })]);
    const ebay = mockEbay();
    expect((await executeCreate(deps(repo, ebay), 7)).approval_hash).toMatchObject({ approved: null, stale: true });
    const r = await executeCreate(deps(repo, ebay), 7, { execute: true });
    expect(r).toMatchObject({ outcome: "refused", refused_code: "stale_approval", refused: expect.stringMatching(/no approved payload hash/) });
    expect(ebayCalls(ebay)).toBe(0);
  });

  it("publish checks the create's approved hash against the current card", async () => {
    const m = memRepo([approved()]);
    const ebay = mockEbay();
    await executeCreate(deps(m.repo, ebay), 7, { execute: true });
    m.state.actions.push(approved({ id: 40, action: "publish", params: {}, approval_ref: "msg-2" }));
    expect((await executePublish(deps(m.repo, ebay), 40)).approval_hash?.stale).toBe(false);
    m.state.card.grade = "9";
    const dry = await executePublish(deps(m.repo, ebay), 40);
    expect(dry).toMatchObject({ outcome: "dry_run", approval_hash: { stale: true } });
    const r = await executePublish(deps(m.repo, ebay), 40, { execute: true });
    expect(r).toMatchObject({ outcome: "refused", refused_code: "stale_approval" });
    expect(ebay.publishOffer).not.toHaveBeenCalled();
    m.state.card.grade = "10";
    expect((await executePublish(deps(m.repo, ebay), 40, { execute: true })).outcome).toBe("succeeded");
  });
});

describe("approvalOf", () => {
  it("needs johnny, a ref, and an approved-or-later status", () => {
    expect(approvalOf({ status: "approved", approved_by: "johnny", approval_ref: "m" }).approved).toBe(true);
    expect(approvalOf({ status: "proposed", approved_by: null, approval_ref: null }).approved).toBe(false);
    expect(approvalOf({ status: "approved", approved_by: "johnny", approval_ref: "" }).approved).toBe(false);
    expect(approvalOf({ status: "failed", approved_by: "johnny", approval_ref: "m" }).approved).toBe(false);
  });
});

describe("createImageFromFile (Media API, injected fetch)", () => {
  it("posts multipart to apim and returns imageUrl; falls back to the Location resource", async () => {
    const { createImageFromFile, MEDIA_BASE } = await import("../media");
    const calls: { url: string; method?: string; body?: unknown }[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body });
      if (init?.method === "POST") return new Response("", { status: 201, headers: { location: `${MEDIA_BASE.production}/commerce/media/v1_beta/image/abc` } });
      return new Response(JSON.stringify({ imageUrl: "https://i.ebayimg.com/abc.jpg", expirationDate: "2027-01-01T00:00:00Z" }), { status: 200 });
    });
    const out = await createImageFromFile({ base: MEDIA_BASE.production, fetch: fetchFn, token: async () => "t" },
      { bytes: new Uint8Array([1]), mime: "image/jpeg", filename: "card-113-front.jpg" });
    expect(out).toEqual({ imageUrl: "https://i.ebayimg.com/abc.jpg", expiresAt: "2027-01-01T00:00:00Z" });
    expect(calls[0]).toMatchObject({ url: "https://apim.ebay.com/commerce/media/v1_beta/image/create_image_from_file", method: "POST" });
    expect(calls[0].body).toBeInstanceOf(FormData);
    expect((calls[0].body as FormData).get("image")).toBeInstanceOf(Blob);
    expect(calls[1]).toMatchObject({ url: "https://apim.ebay.com/commerce/media/v1_beta/image/abc", method: "GET" });
  });
});

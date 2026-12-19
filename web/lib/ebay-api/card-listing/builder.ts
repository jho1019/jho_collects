import { usd } from "../http";
import { parsePrice } from "../money";
import { ApiError } from "../errors";
import { buildCondition, GRADE_ASPECT_VALUES, GRADER_ASPECT_NAMES } from "../cdp/conditions";
import { DEFAULT_CATEGORY_ID, type InventoryItemPayload, type OfferPayload, type PolicyIds } from "../cdp/payloads";
import {
  fulfillmentPolicyName, needsTrackedShipping, RAW_ENVELOPE_MAX_PRICE, RAW_ENVELOPE_POLICY_ID, recommendedFulfillmentPolicy,
  SLABS_TRACKED_POLICY_ID,
} from "./fulfillment";

// One `cards` row (+ its card_primary_images rows) -> the exact Sell Inventory
// API payloads for a NEW listing:
//   inventory item  PUT  /sell/inventory/v1/inventory_item/{sku}
//   offer           POST /sell/inventory/v1/offer        (left UNPUBLISHED)
//
// Pure: no I/O, no env, no clock. Policy ids arrive already resolved
// (policies.ts resolvePolicies, which never auto-picks fulfillment). The price
// comes ONLY from the approved proposal: est_value / list_price are never read.
//
// The SKU is cards.sku when set, else the deterministic "card-<id>". The
// builder only computes it; the create executor persists it to cards.sku when
// the create actually runs, never at proposal time.
//
// Errors are typed and never throw: a proposal preview shows them, the
// executor refuses while any remain.

export const CARD_TITLE_MAX = 80;
const SKU_MAX = 50;
const CERT_MAX = 30;

/** The cards columns the builder reads. */
export interface CardForListing {
  id: number;
  sku: string | null;
  title: string;
  player: string | null;
  year: string | null;
  set_name: string | null;
  card_number: string | null;
  parallel: string | null;
  grader: string | null;
  grade: string | null;
  cert_number: string | null;
  sport: string | null;
  serial_number?: string | null;
  category: string;
  status: string;
}

export const CARD_LISTING_COLUMNS =
  "id, sku, title, player, year, set_name, card_number, parallel, grader, grade, cert_number, sport, serial_number, category, status";

/** A card_primary_images row (schema/033), the columns the builder reads. */
export interface PrimaryImageRow {
  card_id: number;
  side: "front" | "back";
  source: "upload" | "psa";
  /** coalesce(ebay_path, storage_path): the object to send to the Media API. */
  listing_path: string;
  /** MIME of storage_path. When ebay_path is set the listing object is always JPEG. */
  mime: string;
  ebay_path: string | null;
  sha256: string;
}

export const PRIMARY_IMAGE_COLUMNS = "card_id, side, source, listing_path, mime, ebay_path, sha256";

export type PolicyName = "fulfillment" | "payment" | "return" | "location";

export type BuilderError =
  | { code: "missing_config"; message: string; missing: PolicyName[] }
  | { code: "missing_sport"; message: string }
  | { code: "missing_front_photo"; message: string }
  | { code: "invalid_price"; message: string }
  | { code: "invalid_sku"; message: string }
  | { code: "invalid_title"; message: string }
  | { code: "condition"; message: string }
  | { code: "personal_collection"; message: string }
  | { code: "card_sold"; message: string }
  | { code: "fulfillment_policy_mismatch"; message: string };

export type BuilderErrorCode = BuilderError["code"];

/** Errors that are about the card itself (re-proposing will not fix them; editing the card will). */
export const CARD_DATA_ERRORS: ReadonlySet<BuilderErrorCode> = new Set([
  "missing_sport", "invalid_sku", "invalid_title", "condition", "personal_collection", "card_sold",
]);

export interface PlannedPhoto {
  side: "front" | "back";
  source: "upload" | "psa";
  bucket: "card-images";
  path: string;
  mime: string;
  sha256: string;
}

export interface CardListingInput {
  card: CardForListing;
  images: readonly PrimaryImageRow[];
  /** The approved proposal's price (params.price). Required. */
  price: unknown;
  policies: PolicyIds;
  marketplaceId: string;
  /** Ungraded cards only: Card Condition (e.g. "near mint or better" or 400010). Never defaulted. */
  cardCondition?: string | null;
  /**
   * eBay Picture Services URLs from the Media API upload, in photo order
   * (front, back). Omitted before upload: the payload then carries
   * placeholders (plannedImageUrl) so a dry run shows where they go.
   */
  imageUrls?: string[];
}

export interface CardListing {
  ok: boolean;
  errors: BuilderError[];
  warnings: string[];
  card_id: number;
  sku: string;
  /** "card" = cards.sku already set; "generated" = card-<id>, persisted only when the create executes. */
  sku_source: "card" | "generated";
  title: string;
  price: string | null;
  graded: boolean | null;
  condition: { conditionId: string; condition: string; grader: string | null; grade: string | null; cert: string | null } | null;
  aspects: Record<string, string[]>;
  photos: PlannedPhoto[];
  inventoryItem: InventoryItemPayload;
  offer: OfferPayload;
}

/** eBay "Sport" aspect values for the sports the ledger records (lower-case keys). */
export const SPORT_ASPECT: Record<string, string> = {
  baseball: "Baseball",
  football: "Football",
  "american football": "Football",
  basketball: "Basketball",
  hockey: "Ice Hockey",
  "ice hockey": "Ice Hockey",
  soccer: "Soccer",
  golf: "Golf",
  tennis: "Tennis",
  boxing: "Boxing",
  wrestling: "Wrestling",
  racing: "Auto Racing",
  "auto racing": "Auto Racing",
  nascar: "Auto Racing",
  mma: "Mixed Martial Arts (MMA)",
  ufc: "Mixed Martial Arts (MMA)",
};

/** Placeholder for a photo not uploaded yet (dry runs and previews only). */
export const plannedImageUrl = (side: "front" | "back") => `pending-media-upload:${side}`;

export const generatedSku = (cardId: number) => `card-${cardId}`;

const clean = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();

function validSku(sku: string): boolean {
  return sku.length >= 1 && sku.length <= SKU_MAX && !/[\s/?#%\\]/.test(sku);
}

/** Cut `s` to at most `max` chars at a word boundary (a single over-long word is hard-cut). */
export function trimToWords(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const at = cut.lastIndexOf(" ");
  return (at > 0 ? cut.slice(0, at) : s.slice(0, max)).replace(/[\s,;:/-]+$/, "");
}

/** Leading words of `s` that fit in `max` chars, never cutting a word; "" if not even the first fits. */
function wordPrefix(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = "";
  for (const w of s.split(" ")) {
    const next = out ? `${out} ${w}` : w;
    if (next.length > max) break;
    out = next;
  }
  return out.replace(/[\s,;:/&+-]+$/, "");
}

/** True when `set` already begins with `year` as a whole token ("2023" + "2023-24 Donruss Optic"). */
export function setStartsWithYear(set: string, year: string): boolean {
  return !!year && set.startsWith(year) && (set.length === year.length || /[\s/-]/.test(set[year.length]));
}

/**
 * "1998 Bowman Chrome #1 Peyton Manning Refractor PSA 10". The year is left
 * out when the set name already starts with it ("2023-24 Donruss Optic").
 * Too long for 80 chars: drop the parallel first, then shorten the set name
 * at a word boundary (dropping it if no word fits), and only then cut the end.
 * Player, number and grader + grade survive. Falls back to cards.title when
 * the structured fields are empty.
 */
export function buildCardTitle(card: CardForListing): string {
  if (!clean(card.player) && !clean(card.set_name)) return trimToWords(clean(card.title), CARD_TITLE_MAX);
  const year = clean(card.year);
  const num = clean(card.card_number);
  const set = clean(card.set_name);
  const slab = [clean(card.grader), clean(card.grade)].filter(Boolean).join(" ");
  const make = (s: string, parallel: string) =>
    [setStartsWithYear(s, year) ? "" : year, s, num ? `#${num.replace(/^#/, "")}` : "", clean(card.player), parallel, slab]
      .filter(Boolean).join(" ");
  for (const parallel of [clean(card.parallel), ""]) {
    const full = make(set, parallel);
    if (full.length <= CARD_TITLE_MAX) return full;
  }
  // Without the parallel and still too long: shorten the set. The year is
  // re-added by make() if the shortened set no longer starts with it.
  const over = make(set, "").length - CARD_TITLE_MAX;
  for (let room = set.length - over; room > 0; room--) {
    const short = wordPrefix(set, room);
    if (short !== set && make(short, "").length <= CARD_TITLE_MAX) return make(short, "");
  }
  return trimToWords(make("", ""), CARD_TITLE_MAX);
}

const POLICY_FIELDS: [keyof PolicyIds, PolicyName][] = [
  ["fulfillmentPolicyId", "fulfillment"],
  ["paymentPolicyId", "payment"],
  ["returnPolicyId", "return"],
  ["merchantLocationKey", "location"],
];

export function missingPolicies(p: PolicyIds): PolicyName[] {
  return POLICY_FIELDS.filter(([k]) => !p[k]?.trim()).map(([, n]) => n);
}

export function buildCardListing(input: CardListingInput): CardListing {
  const { card } = input;
  const errors: BuilderError[] = [];
  const warnings: string[] = [];

  // ---- SKU
  const own = clean(card.sku);
  const sku = own || generatedSku(card.id);
  const sku_source: CardListing["sku_source"] = own ? "card" : "generated";
  if (!validSku(sku)) errors.push({ code: "invalid_sku", message: `SKU "${sku}" is not a valid eBay SKU (1-${SKU_MAX} chars, no spaces, / ? # % \\)` });

  // ---- card state
  if (card.category === "pc") errors.push({ code: "personal_collection", message: `card ${card.id} is personal collection (category pc): it is never listed` });
  if (card.status === "sold") errors.push({ code: "card_sold", message: `card ${card.id} is already sold` });

  // ---- price: the approved proposal only
  let price: string | null = null;
  try {
    price = parsePrice(input.price, "price");
  } catch (e) {
    errors.push({ code: "invalid_price", message: e instanceof ApiError ? e.message : "price is not valid" });
  }

  // ---- title
  const title = buildCardTitle(card);
  if (!title) errors.push({ code: "invalid_title", message: `card ${card.id} has no title, player or set to build a listing title from` });

  // ---- condition (graded when the card has a grader or grade)
  const cert = clean(card.cert_number) || null;
  const graded = Boolean(clean(card.grader) || clean(card.grade));
  const cond = buildCondition(graded
    ? { graded: "yes", grader: clean(card.grader), grade: clean(card.grade), certNumber: cert ?? undefined }
    : { graded: "no", cardCondition: clean(input.cardCondition) });
  if (!cond.ok) for (const m of cond.errors) errors.push({ code: "condition", message: m });
  if (graded && !cert) warnings.push("graded card has no cert number; Certification Number descriptor omitted");
  if (cert && cert.length > CERT_MAX) warnings.push(`cert number is ${cert.length} chars; eBay allows ${CERT_MAX}`);

  // ---- aspects (names as CDP's File Exchange export uses them, cdp/mapping.ts)
  const aspects: Record<string, string[]> = {};
  const sportRaw = clean(card.sport);
  if (!sportRaw) {
    errors.push({ code: "missing_sport", message: `card ${card.id} has no sport; Sport is a required eBay aspect (set cards.sport)` });
  } else {
    const mapped = SPORT_ASPECT[sportRaw.toLowerCase()];
    if (!mapped) warnings.push(`sport "${sportRaw}" has no known eBay value; sent as written`);
    aspects.Sport = [mapped ?? sportRaw.replace(/\b\w/g, (c) => c.toUpperCase())];
  }
  const put = (name: string, v: string | null | undefined) => {
    const c = clean(v);
    if (c) aspects[name] = [c.slice(0, 65)];
  };
  put("Player/Athlete", card.player);
  put("Year Manufactured", card.year);
  put("Set", card.set_name);
  put("Card Number", card.card_number);
  put("Parallel/Variety", card.parallel);
  if (cond.ok) {
    aspects.Graded = [cond.value.graded ? "Yes" : "No"];
    if (cond.value.graded) {
      const graderId = cond.value.conditionDescriptors.find((d) => d.name === "27501")?.values?.[0];
      put("Professional Grader", (graderId && GRADER_ASPECT_NAMES[graderId]) || card.grader);
      const g = clean(card.grade).toLowerCase();
      put("Grade", GRADE_ASPECT_VALUES[String(Number(g))] ?? GRADE_ASPECT_VALUES[g] ?? card.grade);
      put("Certification Number", cert);
    }
  }

  // ---- policies: explicit config only
  const missing = missingPolicies(input.policies);
  if (missing.length) {
    errors.push({
      code: "missing_config",
      missing,
      message: `missing eBay listing config: ${missing.join(", ")}. Set them in ebay_config (POST /api/ebay/policies) or env ` +
        "(EBAY_FULFILLMENT_POLICY_ID, EBAY_PAYMENT_POLICY_ID, EBAY_RETURN_POLICY_ID, EBAY_MERCHANT_LOCATION_KEY). Fulfillment is never auto-picked.",
    });
  }

  // ---- shipping: Standard Envelope never for a slab or a card over $20 (fulfillment.ts)
  const fulfillment = input.policies.fulfillmentPolicyId?.trim() || null;
  if (fulfillment === RAW_ENVELOPE_POLICY_ID && (graded || (price !== null && needsTrackedShipping({ graded, price })))) {
    errors.push({
      code: "fulfillment_policy_mismatch",
      message: `shipping policy ${RAW_ENVELOPE_POLICY_ID} "Raw - Envelope" (eBay Standard Envelope) is only for raw cards at ` +
        `$${RAW_ENVELOPE_MAX_PRICE} or less; this card is ${graded ? "graded" : `$${price}`}. ` +
        `Propose again with params.fulfillment_policy_id ${SLABS_TRACKED_POLICY_ID} ("Slabs - Tracked")`,
    });
  } else if (fulfillmentPolicyName(fulfillment) && price !== null) {
    // Advisory only, and only between the two known policies: never auto-selected.
    const rec = recommendedFulfillmentPolicy({ graded, price });
    if (rec !== fulfillment) {
      warnings.push(`shipping rule (raw and <= $${RAW_ENVELOPE_MAX_PRICE} -> Raw - Envelope, else Slabs - Tracked) suggests ` +
        `${rec} "${fulfillmentPolicyName(rec)}", not ${fulfillment} "${fulfillmentPolicyName(fulfillment)}"; ` +
        "not applied automatically: propose with params.fulfillment_policy_id to use it");
    }
  }

  // ---- photos: front then back
  const photos: PlannedPhoto[] = [];
  for (const side of ["front", "back"] as const) {
    const r = input.images.find((i) => i.card_id === card.id && i.side === side);
    if (r) photos.push({ side, source: r.source, bucket: "card-images", path: r.listing_path, mime: r.ebay_path ? "image/jpeg" : r.mime, sha256: r.sha256 });
  }
  if (!photos.some((p) => p.side === "front")) {
    errors.push({ code: "missing_front_photo", message: `card ${card.id} has no front photo (card_primary_images); eBay needs at least one picture` });
  } else if (!photos.some((p) => p.side === "back")) {
    warnings.push("no back photo; listing will have the front only");
  }
  const imageUrls = input.imageUrls ?? photos.map((p) => plannedImageUrl(p.side));
  if (input.imageUrls && input.imageUrls.length !== photos.length) {
    errors.push({ code: "missing_front_photo", message: `expected ${photos.length} uploaded image URLs, got ${input.imageUrls.length}` });
  }

  const description = [
    title,
    cond.ok && cond.value.graded
      ? `Graded ${[clean(card.grader), clean(card.grade)].filter(Boolean).join(" ")}${cert ? `, certification number ${cert}` : ""}.`
      : "",
    "Photos are of the actual card.",
  ].filter(Boolean).join("\n");

  const inventoryItem: InventoryItemPayload = {
    sku,
    locale: "en_US",
    product: { title, description, aspects, imageUrls },
    condition: cond.ok ? cond.value.condition : "",
    conditionDescriptors: cond.ok ? cond.value.conditionDescriptors : [],
    availability: { shipToLocationAvailability: { quantity: 1 } },
  };
  const offer: OfferPayload = {
    sku,
    marketplaceId: input.marketplaceId,
    format: "FIXED_PRICE",
    availableQuantity: 1,
    categoryId: DEFAULT_CATEGORY_ID,
    listingDescription: description,
    listingDuration: "GTC",
    pricingSummary: { price: usd(price ?? "0.00") },
    listingPolicies: {
      fulfillmentPolicyId: input.policies.fulfillmentPolicyId,
      paymentPolicyId: input.policies.paymentPolicyId,
      returnPolicyId: input.policies.returnPolicyId,
    },
    merchantLocationKey: input.policies.merchantLocationKey,
  };

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    card_id: card.id,
    sku,
    sku_source,
    title,
    price,
    graded: cond.ok ? cond.value.graded : null,
    condition: cond.ok
      ? { conditionId: cond.value.conditionId, condition: cond.value.condition, grader: clean(card.grader) || null, grade: clean(card.grade) || null, cert }
      : null,
    aspects,
    photos,
    inventoryItem,
    offer,
  };
}

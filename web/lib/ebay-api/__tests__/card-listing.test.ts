import { describe, expect, it } from "vitest";
import {
  buildCardListing, buildCardTitle, CARD_TITLE_MAX, plannedImageUrl, trimToWords,
} from "../card-listing/builder";
import { previewText } from "../card-listing/preview";
import { CARD_113, IMAGES_113, POLICIES } from "./fixtures/card-113";

// TEST PRICE — a placeholder, NOT the real listing price for card 113.
const TEST_PRICE = "1.23";

const build = (o: Partial<Parameters<typeof buildCardListing>[0]> = {}) =>
  buildCardListing({ card: CARD_113, images: IMAGES_113, price: TEST_PRICE, policies: POLICIES, marketplaceId: "EBAY_US", ...o });

describe("buildCardListing — card 113", () => {
  it("builds the exact inventory item and offer", () => {
    const l = build();
    expect(l.ok).toBe(true);
    expect(l.errors).toEqual([]);
    expect(l.sku).toBe("card-113");
    expect(l.sku_source).toBe("generated");
    expect(l.title).toBe("1998 Bowman Chrome #1 Peyton Manning PSA 10");
    expect(l.price).toBe("1.23");
    expect(l.inventoryItem).toMatchObject({
      sku: "card-113",
      locale: "en_US",
      condition: "LIKE_NEW",
      conditionDescriptors: [
        { name: "27501", values: ["275010"] },
        { name: "27502", values: ["275020"] },
        { name: "27503", additionalInfo: "86716909" },
      ],
      availability: { shipToLocationAvailability: { quantity: 1 } },
      product: { title: "1998 Bowman Chrome #1 Peyton Manning PSA 10", imageUrls: [plannedImageUrl("front"), plannedImageUrl("back")] },
    });
    expect(l.inventoryItem.product.aspects).toEqual({
      Sport: ["Football"],
      "Player/Athlete": ["Peyton Manning"],
      "Year Manufactured": ["1998"],
      Set: ["Bowman Chrome"],
      "Card Number": ["1"],
      Graded: ["Yes"],
      "Professional Grader": ["Professional Sports Authenticator (PSA)"],
      Grade: ["10"],
      "Certification Number": ["86716909"],
    });
    expect(l.offer).toEqual({
      sku: "card-113", marketplaceId: "EBAY_US", format: "FIXED_PRICE", availableQuantity: 1, categoryId: "261328",
      listingDescription: expect.stringContaining("certification number 86716909"), listingDuration: "GTC",
      pricingSummary: { price: { value: "1.23", currency: "USD" } },
      listingPolicies: { fulfillmentPolicyId: "111", paymentPolicyId: "222", returnPolicyId: "333" },
      merchantLocationKey: "home",
    });
  });

  it("orders photos front then back and uses uploaded URLs when given", () => {
    const l = build({ imageUrls: ["https://i.ebayimg.com/f", "https://i.ebayimg.com/b"] });
    expect(l.photos.map((p) => [p.side, p.path, p.bucket])).toEqual([
      ["front", "u/cards/113/front/f.jpg", "card-images"], ["back", "u/cards/113/back/b.jpg", "card-images"],
    ]);
    expect(l.inventoryItem.product.imageUrls).toEqual(["https://i.ebayimg.com/f", "https://i.ebayimg.com/b"]);
  });

  it("uses cards.sku when set", () => {
    const l = build({ card: { ...CARD_113, sku: "MANNING-1" } });
    expect([l.sku, l.sku_source, l.offer.sku, l.inventoryItem.sku]).toEqual(["MANNING-1", "card", "MANNING-1", "MANNING-1"]);
  });

  it("rejects an invalid cards.sku", () => {
    expect(build({ card: { ...CARD_113, sku: "has space" } }).errors.map((e) => e.code)).toContain("invalid_sku");
  });

  it("price comes only from the proposal: required, validated, est/list values ignored", () => {
    expect(build({ price: undefined }).errors.map((e) => e.code)).toEqual(["invalid_price"]);
    expect(build({ price: "0" }).errors.map((e) => e.code)).toEqual(["invalid_price"]);
    expect(build({ price: "1.234" }).errors.map((e) => e.code)).toEqual(["invalid_price"]);
    expect(build({ price: 5 }).price).toBe("5.00");
  });
});

describe("missing config", () => {
  it("lists exactly which policies are missing", () => {
    const l = build({ policies: { fulfillmentPolicyId: null, paymentPolicyId: "222", returnPolicyId: null, merchantLocationKey: null } });
    expect(l.ok).toBe(false);
    const e = l.errors.find((x) => x.code === "missing_config");
    expect(e).toMatchObject({ code: "missing_config", missing: ["fulfillment", "return", "location"] });
  });

  it("all four missing", () => {
    const l = build({ policies: { fulfillmentPolicyId: null, paymentPolicyId: null, returnPolicyId: null, merchantLocationKey: "  " } });
    expect(l.errors).toEqual([expect.objectContaining({ code: "missing_config", missing: ["fulfillment", "payment", "return", "location"] })]);
  });
});

describe("card data errors", () => {
  it("missing sport is a typed error", () => {
    const l = build({ card: { ...CARD_113, sport: null } });
    expect(l.errors.map((e) => e.code)).toEqual(["missing_sport"]);
    expect(l.aspects.Sport).toBeUndefined();
  });

  it("maps sports to eBay values", () => {
    expect(build({ card: { ...CARD_113, sport: "baseball" } }).aspects.Sport).toEqual(["Baseball"]);
    expect(build({ card: { ...CARD_113, sport: "Basketball" } }).aspects.Sport).toEqual(["Basketball"]);
    expect(build({ card: { ...CARD_113, sport: "hockey" } }).aspects.Sport).toEqual(["Ice Hockey"]);
    const odd = build({ card: { ...CARD_113, sport: "cricket" } });
    expect(odd.aspects.Sport).toEqual(["Cricket"]);
    expect(odd.warnings.join()).toMatch(/cricket/);
  });

  it("missing front photo is an error; missing back a warning", () => {
    expect(build({ images: [] }).errors.map((e) => e.code)).toEqual(["missing_front_photo"]);
    const front = build({ images: IMAGES_113.filter((i) => i.side === "front") });
    expect(front.ok).toBe(true);
    expect(front.warnings.join()).toMatch(/no back photo/);
  });

  it("an eBay derivative is always JPEG", () => {
    const l = build({ images: [{ ...IMAGES_113[1], mime: "image/png", ebay_path: "u/cards/113/front/f.ebay.jpg", listing_path: "u/cards/113/front/f.ebay.jpg" }] });
    expect(l.photos[0]).toMatchObject({ path: "u/cards/113/front/f.ebay.jpg", mime: "image/jpeg" });
  });

  it("pc and sold cards are refused", () => {
    expect(build({ card: { ...CARD_113, category: "pc" } }).errors.map((e) => e.code)).toEqual(["personal_collection"]);
    expect(build({ card: { ...CARD_113, status: "sold" } }).errors.map((e) => e.code)).toEqual(["card_sold"]);
  });

  it("ungraded cards need an explicit card condition, never defaulted", () => {
    const raw = { ...CARD_113, grader: null, grade: null, cert_number: null };
    expect(build({ card: raw }).errors.map((e) => e.code)).toEqual(["condition"]);
    const ok = build({ card: raw, cardCondition: "near mint or better" });
    expect(ok.ok).toBe(true);
    expect(ok.inventoryItem.conditionDescriptors).toEqual([{ name: "40001", values: ["400010"] }]);
    expect(ok.aspects.Graded).toEqual(["No"]);
    expect(ok.aspects["Professional Grader"]).toBeUndefined();
  });
});

describe("titles", () => {
  it("never exceeds 80 chars, keeps grader + grade, trims at a word boundary", () => {
    const long = { ...CARD_113, set_name: "Panini Prizm Draft Picks Collegiate Championship Edition", parallel: "Red White and Blue Pulsar Refractor", player: "Christopher Abercrombie" };
    const t = buildCardTitle(long);
    expect(t.length).toBeLessThanOrEqual(CARD_TITLE_MAX);
    expect(t.endsWith(" PSA 10")).toBe(true);
    // The parallel goes first; still too long, so the set is shortened at a word boundary. Player, number and grade stay.
    expect(t).toBe("1998 Panini Prizm Draft Picks Collegiate #1 Christopher Abercrombie PSA 10");
    expect(build({ card: long }).title).toBe(t);
    // Even a short parallel is dropped before the set name is shortened.
    expect(buildCardTitle({ ...long, parallel: "Silver Prizm" })).toBe(t);
    // Dropping the parallel alone fits: the set name stays whole.
    expect(buildCardTitle({ ...long, set_name: "Panini Prizm Draft Picks", parallel: "Red White and Blue Pulsar Refractor Die Cut Edition" }))
      .toBe("1998 Panini Prizm Draft Picks #1 Christopher Abercrombie PSA 10");
  });

  it("falls back to cards.title when structured fields are empty", () => {
    expect(buildCardTitle({ ...CARD_113, player: null, set_name: null, title: "  Mystery  slab " })).toBe("Mystery slab");
  });

  it("trimToWords", () => {
    expect(trimToWords("aaa bbb ccc", 7)).toBe("aaa bbb");
    expect(trimToWords("abcdefghij", 4)).toBe("abcd");
    expect(trimToWords("short", 80)).toBe("short");
  });
});

describe("previewText", () => {
  it("labels a generated SKU and missing policies", () => {
    const l = build({ policies: { ...POLICIES, fulfillmentPolicyId: null } });
    const t = previewText(l, { policies: [
      { name: "fulfillment", id: null, source: "unset" }, { name: "payment", id: "222", source: "config" },
      { name: "return", id: "333", source: "config" }, { name: "location", id: "home", source: "env" },
    ] });
    expect(t).toContain("Title:     1998 Bowman Chrome #1 Peyton Manning PSA 10");
    expect(t).toContain("$1.23 USD");
    expect(t).toContain("PSA 10, cert 86716909");
    expect(t).toContain("fulfillment: MISSING");
    expect(t).toContain("payment: 222 (from config)");
    expect(t).toContain("Photos:    2 (front/upload, back/upload)");
    expect(t).toContain("card-113 (generated; written to cards.sku only when the create executes)");
    expect(t).toContain("[missing_config]");
  });
});

// Shipping (fulfillment) policy rules for card -> eBay creates. Pure.
//
// The seller's two card shipping policies (Seller Hub > Business policies):
//   281678430016  "Raw - Envelope"   eBay Standard Envelope
//   281678431016  "Slabs - Tracked"  tracked package (ebay_config default)
//
// Split approved by Johnny on Dec 15 2026:
//   raw AND price <= $20.00   -> Raw - Envelope
//   graded OR price > $20.00  -> Slabs - Tracked
//
// The rule is ADVISORY ONLY: nothing here selects a policy. A create uses the
// configured policy unless the proposal carries an explicit
// params.fulfillment_policy_id (passed to resolvePolicies as the request
// override). The builder turns Raw - Envelope on a graded or > $20 card into a
// blocking error, and shows the rule's suggestion as a warning when it differs.

export const RAW_ENVELOPE_POLICY_ID = "281678430016";
export const SLABS_TRACKED_POLICY_ID = "281678431016";
/** Highest price (USD, inclusive) that may ship on Raw - Envelope. */
export const RAW_ENVELOPE_MAX_PRICE = "20.00";

/** Names of the known fulfillment policies, for previews. */
export const KNOWN_FULFILLMENT_POLICIES: Readonly<Record<string, string>> = {
  [RAW_ENVELOPE_POLICY_ID]: "Raw - Envelope",
  [SLABS_TRACKED_POLICY_ID]: "Slabs - Tracked",
};

export const fulfillmentPolicyName = (id: string | null | undefined): string | null =>
  (id && KNOWN_FULFILLMENT_POLICIES[id]) || null;

const cents = (price: string) => Math.round(Number(price) * 100);

/** True when the card may not ship Standard Envelope: graded, or priced over $20.00. */
export function needsTrackedShipping(o: { graded: boolean; price: string }): boolean {
  return o.graded || cents(o.price) > cents(RAW_ENVELOPE_MAX_PRICE);
}

/** The policy the approved split rule recommends. A suggestion, never applied automatically. */
export function recommendedFulfillmentPolicy(o: { graded: boolean; price: string }): string {
  return needsTrackedShipping(o) ? SLABS_TRACKED_POLICY_ID : RAW_ENVELOPE_POLICY_ID;
}

/**
 * resolvePolicies request overrides for a create, from its stored params.
 * Used by BOTH propose.ts (preview + payload hash) and create-executor.ts
 * (rebuild), so the approved hash and the executed offer agree. An explicit
 * params.fulfillment_policy_id is the only override; absent = config/env.
 */
export function createPolicyOverrides(params: Record<string, unknown>): { fulfillmentPolicyId?: string } {
  const f = params.fulfillment_policy_id;
  return typeof f === "string" && f.trim() ? { fulfillmentPolicyId: f.trim() } : {};
}

import type { PolicySource } from "../policies";
import type { CardListing, PolicyName } from "./builder";

// Plain-text preview of a card -> eBay create, for Bowser Jr. to paste into
// chat before asking Johnny to approve. Pure.

export interface PolicyLine {
  name: PolicyName;
  id: string | null;
  source: PolicySource;
  /** Known policy name (fulfillment.ts KNOWN_FULFILLMENT_POLICIES), when there is one. */
  label?: string | null;
}

export function previewText(l: CardListing, o: { policies: PolicyLine[]; actionId?: number | null }): string {
  const lines: string[] = [];
  lines.push(`eBay CREATE proposal${o.actionId ? ` #${o.actionId}` : ""} — card ${l.card_id} (offer is created UNPUBLISHED; publishing needs a second approval)`);
  lines.push(`Title:     ${l.title} (${l.title.length}/80)`);
  lines.push(`Price:     ${l.price ? `$${l.price} USD` : "INVALID"} (fixed price, GTC, qty 1, category ${l.offer.categoryId})`);
  if (l.condition) {
    lines.push(l.graded
      ? `Condition: Graded (${l.condition.conditionId}) — ${l.condition.grader ?? "?"} ${l.condition.grade ?? "?"}, cert ${l.condition.cert ?? "none"}`
      : `Condition: Ungraded (${l.condition.conditionId})`);
  } else {
    lines.push("Condition: NOT BUILT (see errors)");
  }
  lines.push("Aspects:");
  for (const [k, v] of Object.entries(l.aspects)) lines.push(`  ${k}: ${v.join(", ")}`);
  lines.push("Policies:");
  for (const p of o.policies) {
    lines.push(`  ${p.name}: ${p.id ? `${p.id}${p.label ? ` "${p.label}"` : ""} (from ${p.source === "request" ? "request: params.fulfillment_policy_id" : p.source})` : "MISSING"}`);
  }
  const front = l.photos.some((p) => p.side === "front");
  lines.push(`Photos:    ${l.photos.length} (${l.photos.map((p) => `${p.side}/${p.source}`).join(", ") || "none"})${front ? "" : " — WARNING: no front photo, cannot execute"}`);
  lines.push(`SKU:       ${l.sku}${l.sku_source === "generated" ? " (generated; written to cards.sku only when the create executes)" : " (cards.sku)"}`);
  if (l.errors.length) {
    lines.push("Blocks execution:");
    for (const e of l.errors) lines.push(`  - [${e.code}] ${e.message}`);
  }
  if (l.warnings.length) {
    lines.push("Warnings:");
    for (const w of l.warnings) lines.push(`  - ${w}`);
  }
  return lines.join("\n");
}

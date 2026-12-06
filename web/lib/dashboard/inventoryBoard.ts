// Dashboard Inventory + PC board (spec 18). Pure: rows in, a serializable
// model out. All money is integer cents. Today's snapshot; it never follows
// the dashboard's date range.
//
// Value rules
//   * est_value is an estimate (mostly Card Dealer Pro). A card without one is
//     flagged ("missing a price") and NEVER counted as $0: it adds to the card
//     counts, not to any value.
//   * Bulk boxes (bulk_lots, every location summed per bucket) count toward
//     Selling and nowhere else: Selling $ = valued selling singles + bulk
//     total_value; Selling cards = all selling singles + bulk card_count. The
//     footer bulk row is a summary of what is already inside Selling.
//
// Cost / gap choice
//   * cost = sum of acquisition_cost over the single cards that have one
//     (known costs only, all three groups), shown with "N of M cards have a
//     cost" where M = single cards. Bulk boxes have no cost basis
//     (bulk_lots.total_cost is unused and its cost-basis treatment is an open
//     decision in docs/DECISIONS.md), so bulk is excluded from cost and gap.
//   * gap = sum(est_value - acquisition_cost) over ONLY the cards that have
//     both. Comparing total value to known cost would set the value of 80
//     cards against the cost of 13 and read as a huge fake gain.
//
// Sealed (Johnny, Dec 5: "Include sealed in the big inventory total")
//   * Held sealed units (isSealedHeld: held OR listed, pc included) add a
//     fourth "Sealed" segment and roll into totalCents. Each unit is valued
//     at est_value, falling back to acquisition_cost when est is missing (the
//     same rule as the Sealed board's split bar); a unit with neither adds 0
//     and is counted in sealed.missingEst.
//   * sealed.atCostCents is the part of the Sealed segment counted at cost
//     (cost of held units with no est); the segment sub-line and footnote
//     show it so the legend reconciles with the est-only Sealed board.
//   * Headline cost and gap include held sealed (Daisy, Dec 5 review):
//     cost.knownCents = card known cost + held sealed known cost;
//     gap = sum(est - cost) over cards with both PLUS held sealed units with
//     both. The counts stay split (cost.withCost / cost.sealedWithCost,
//     gap.cards / gap.sealedUnits) so the copy can say "1 card + 12 sealed
//     units" and never calls a sealed unit a card.
//   * Everything else stays cards (+ bulk) only: groups, singles,
//     missingPrice and the Selling breakdown.
//   * No held sealed units -> no Sealed segment and sealed = null.

import { BUCKETS, type Bucket } from "@/lib/inventory-import/overrides";
import { bucketFor } from "@/lib/inventory-import/plan";
import { INVENTORY_GROUPS, inventoryGroup, type InventoryGroup } from "@/lib/inventoryGroups";
import { sealedHeldValue } from "@/lib/sealedView";
import { money } from "./format";

export type BoardCard = {
  id: number;
  status: string;
  category: string | null;
  intent: string | null;
  /** cents; null = no cost recorded */
  acquisition_cost: number | null;
  /** cents; null = no price (never $0) */
  est_value: number | null;
};

export type BoardBulkLot = {
  bucket: Bucket;
  card_count: number;
  /** cents (bulk_lots.total_value, generated card_count * unit_price) */
  total_value: number;
  location?: string | null;
};

export type GroupTotals = {
  /** Sum of est_value over cards that have one (+ bulk for Selling). */
  valueCents: number;
  /** All cards in the group (Selling includes bulk box cards). */
  cards: number;
  /** Single cards with an est_value. */
  valuedCards: number;
  /** Single cards with no est_value (bulk is always valued). */
  missingPrice: number;
};

/** A held sealed unit for the total (money in cents; see lib/dashboard/sealedBoard.ts). */
export type BoardSealedUnit = {
  status: string;
  acquisition_cost: number | null;
  est_value: number | null;
};

export type SegmentKey = InventoryGroup | "sealed";

export type Segment = {
  key: SegmentKey;
  label: string;
  valueCents: number;
  /** Bar width in percent; 0 for an empty group, MIN_SEGMENT_PCT at least otherwise. */
  widthPct: number;
};

export type BreakdownRow = {
  key: string;
  label: string;
  kind: "tier" | "box" | "missing";
  count: number;
  /** null = no value to show ("—"), only for the missing-price row. */
  valueCents: number | null;
};

export type InventoryBoardModel = {
  groups: Record<InventoryGroup, GroupTotals>;
  segments: Segment[];
  /** Selling + Holding + PC (bulk is inside Selling) + held Sealed. */
  totalCents: number;
  /**
   * Held sealed (est, else cost). atCostCents = the part counted at cost
   * (cost of held units with no est). null when there are no held sealed units.
   */
  sealed: { valueCents: number; units: number; missingEst: number; atCostCents: number } | null;
  /** Single cards in the three groups (bulk excluded). */
  singles: number;
  /**
   * knownCents = card known cost + held sealed known cost. withCost / singles
   * are CARDS only ("N of M cards have a cost"); sealedWithCost = held sealed
   * units with a cost (0 when there is no held sealed).
   */
  cost: { knownCents: number; withCost: number; singles: number; sealedWithCost: number };
  /**
   * sum(est - cost) over cards with both + held sealed units with both.
   * cards = cards with both; sealedUnits = held sealed units with both.
   * null when nothing has both.
   */
  gap: { cents: number; cards: number; sealedUnits: number } | null;
  /** Single cards (three groups) with no est_value. */
  missingPrice: number;
  bulk: { buckets: { bucket: Bucket; label: string; count: number; valueCents: number }[]; cards: number; valueCents: number };
  /** The Selling breakdown panel; total equals the Selling segment exactly. */
  selling: { rows: BreakdownRow[]; total: { count: number; valueCents: number }; caption: string };
};

export const GROUP_LABEL: Record<SegmentKey, string> = {
  selling: "Selling",
  holding: "Holding",
  pc: "PC",
  sealed: "Sealed",
};

export const BUCKET_LABEL: Record<Bucket, string> = { "1": "$1", "3": "$3", "5": "$5", "6_20": "$6–20" };

/** Smallest bar width a non-zero group gets, so a $3 PC still shows. */
export const MIN_SEGMENT_PCT = 3;

// Selling singles by est_value tier, ROUNDING DOWN, with the importer's own
// thresholds (BUCKET_THRESHOLDS / bucketFor in inventory-import/plan.ts,
// cents; a test pins TIER_CAPTION to those thresholds):
//   $1     under $2.00
//   $3     $2.00 – $3.99
//   $5     $4.00 – $5.99
//   $6–20  $6.00 – $20.00 inclusive
//   $20+   over $20.00 (bucketFor returns null)
export type Tier = Bucket | "20_plus";
export const TIERS: readonly Tier[] = [...BUCKETS, "20_plus"];
export const TIER_LABEL: Record<Tier, string> = { ...BUCKET_LABEL, "20_plus": "$20+" };
// User-facing copy (Daisy, PR #46) no longer says "round down", but the
// buckets still round down via BUCKET_THRESHOLDS; behaviour is unchanged.
// The board appends " Missing price is counted, never valued at $0."
export const TIER_CAPTION = "Tiers: $1 under $2 · $3 $2–3.99 · $5 $4–5.99 · $6–20 · $20+.";

export function tierFor(cents: number): Tier {
  return bucketFor(cents) ?? "20_plus";
}

/** Proportional widths, a minimum for any non-zero group, summing to 100. */
export function segmentWidths(values: number[]): number[] {
  const total = values.reduce((s, v) => s + Math.max(v, 0), 0);
  if (total <= 0) return values.map(() => 0);
  const raw = values.map((v) => (v > 0 ? (v / total) * 100 : 0));
  const small = raw.map((p) => p > 0 && p < MIN_SEGMENT_PCT);
  const bumped = small.filter(Boolean).length;
  const restRaw = raw.reduce((s, p, i) => (small[i] ? s : s + p), 0);
  const restScale = restRaw > 0 ? (100 - bumped * MIN_SEGMENT_PCT) / restRaw : 0;
  return raw.map((p, i) => (p === 0 ? 0 : small[i] ? MIN_SEGMENT_PCT : p * restScale));
}

export function buildInventoryBoard(
  cards: BoardCard[],
  bulkLots: BoardBulkLot[],
  sealedUnits: BoardSealedUnit[] = [],
): InventoryBoardModel {
  const empty = (): GroupTotals => ({ valueCents: 0, cards: 0, valuedCards: 0, missingPrice: 0 });
  const groups: Record<InventoryGroup, GroupTotals> = { selling: empty(), holding: empty(), pc: empty() };

  const tiers = new Map<Tier, { count: number; valueCents: number }>(
    TIERS.map((t) => [t, { count: 0, valueCents: 0 }]),
  );
  let singles = 0;
  let knownCost = 0;
  let withCost = 0;
  let gapCents = 0;
  let gapCards = 0;

  for (const c of cards) {
    const g = inventoryGroup(c);
    if (!g) continue; // sold / traded: not inventory
    singles++;
    const t = groups[g];
    t.cards++;
    if (c.est_value == null) {
      t.missingPrice++;
    } else {
      t.valuedCards++;
      t.valueCents += c.est_value;
      if (g === "selling") {
        const tier = tiers.get(tierFor(c.est_value))!;
        tier.count++;
        tier.valueCents += c.est_value;
      }
    }
    if (c.acquisition_cost != null) {
      withCost++;
      knownCost += c.acquisition_cost;
      if (c.est_value != null) {
        gapCards++;
        gapCents += c.est_value - c.acquisition_cost;
      }
    }
  }

  // Bulk: sum every location into its bucket, then into Selling only.
  const bulkBy = new Map<Bucket, { count: number; valueCents: number }>(
    BUCKETS.map((b) => [b, { count: 0, valueCents: 0 }]),
  );
  for (const l of bulkLots) {
    const b = bulkBy.get(l.bucket);
    if (!b) throw new Error(`bulk_lots: unknown bucket ${String(l.bucket)}`);
    b.count += l.card_count;
    b.valueCents += l.total_value;
  }
  const bulkBuckets = BUCKETS.map((b) => ({ bucket: b, label: BUCKET_LABEL[b], ...bulkBy.get(b)! }));
  const bulkCards = bulkBuckets.reduce((s, b) => s + b.count, 0);
  const bulkValue = bulkBuckets.reduce((s, b) => s + b.valueCents, 0);
  groups.selling.cards += bulkCards;
  groups.selling.valueCents += bulkValue;

  // Held sealed: est_value, else cost, else 0 per unit (sealedHeldValue).
  const sh = sealedHeldValue(sealedUnits);
  const sealed =
    sh.units > 0
      ? { valueCents: sh.valueCents, units: sh.units, missingEst: sh.missingEst, atCostCents: sh.atCostCents }
      : null;

  const keys: SegmentKey[] = sealed ? [...INVENTORY_GROUPS, "sealed"] : [...INVENTORY_GROUPS];
  const valueOf = (k: SegmentKey) => (k === "sealed" ? (sealed?.valueCents ?? 0) : groups[k].valueCents);
  const totalCents = keys.reduce((s, k) => s + valueOf(k), 0);
  const widths = segmentWidths(keys.map(valueOf));
  const segments = keys.map((k, i) => ({
    key: k,
    label: GROUP_LABEL[k],
    valueCents: valueOf(k),
    widthPct: widths[i],
  }));

  const rows: BreakdownRow[] = [
    ...TIERS.map((t) => ({ key: `tier-${t}`, label: TIER_LABEL[t], kind: "tier" as const, ...tiers.get(t)! })),
    ...bulkBuckets.map((b) => ({
      key: `box-${b.bucket}`,
      label: `${b.label} box`,
      kind: "box" as const,
      count: b.count,
      valueCents: b.valueCents,
    })),
    { key: "missing", label: "missing price", kind: "missing", count: groups.selling.missingPrice, valueCents: null },
  ];
  const total = rows.reduce(
    (s, r) => ({ count: s.count + r.count, valueCents: s.valueCents + (r.valueCents ?? 0) }),
    { count: 0, valueCents: 0 },
  );

  return {
    groups,
    segments,
    totalCents,
    sealed,
    singles,
    cost: { knownCents: knownCost + sh.knownCostCents, withCost, singles, sealedWithCost: sh.withCost },
    gap:
      gapCards + sh.gapUnits > 0
        ? { cents: gapCents + sh.gapCents, cards: gapCards, sealedUnits: sh.gapUnits }
        : null,
    missingPrice: INVENTORY_GROUPS.reduce((s, g) => s + groups[g].missingPrice, 0),
    bulk: { buckets: bulkBuckets, cards: bulkCards, valueCents: bulkValue },
    selling: { rows, total, caption: TIER_CAPTION },
  };
}

// ------------------------------------------------------------------ copy
// Pure strings for the board (InventoryBoard.tsx), here so they are tested.

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "1 card + 12 sealed units" / "3 cards" / "12 sealed units"; zero sides dropped. "" when both are 0. */
export function itemsText(cards: number, sealedUnits: number): string {
  return [cards > 0 ? plural(cards, "card") : "", sealedUnits > 0 ? plural(sealedUnits, "sealed unit") : ""]
    .filter(Boolean)
    .join(" + ");
}

/**
 * Text after "Known cost $X · ". With no held sealed it is the cards-only
 * "N of M cards have a cost"; with held sealed it counts what has a cost,
 * "1 card + 12 sealed units". null = no cost line amount to show (no cards
 * and no held sealed: "No single cards on hand yet.").
 */
export function costItemsText(m: Pick<InventoryBoardModel, "cost" | "sealed" | "singles">): string | null {
  const c = m.cost;
  if (!m.sealed) {
    if (m.singles === 0) return null;
    return `${c.withCost} of ${plural(c.singles, "card")} ${c.singles === 1 ? "has" : "have"} a cost`;
  }
  return itemsText(c.withCost, c.sealedWithCost) || "nothing has a cost yet";
}

/** Text after the gap amount: "vs cost on the 1 card + 10 sealed units that have both". */
export function gapItemsText(gap: NonNullable<InventoryBoardModel["gap"]>): string {
  const n = gap.cards + gap.sealedUnits;
  return `vs cost on the ${itemsText(gap.cards, gap.sealedUnits)} that ${n === 1 ? "has" : "have"} both`;
}

/** Sealed segment sub-line: "12 units · $125.00 at cost", or "12 units" when nothing is counted at cost. */
export function sealedSegmentSub(s: NonNullable<InventoryBoardModel["sealed"]>): string {
  const units = plural(s.units, "unit");
  return s.atCostCents > 0 ? `${units} · ${money(s.atCostCents, { signed: false })} at cost` : units;
}

/** Footnote aside: "(2 units without an est. counted at cost)", or null when none. */
export function sealedAtCostNote(s: NonNullable<InventoryBoardModel["sealed"]>): string | null {
  return s.missingEst > 0 ? `(${plural(s.missingEst, "unit")} without an est. counted at cost)` : null;
}

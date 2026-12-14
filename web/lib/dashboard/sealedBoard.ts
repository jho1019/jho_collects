// Dashboard SEALED · HELD board (Daisy's sealed spec §2) and the Sealed slice
// of the Inventory board's headline total. Pure: rows in, a serializable
// model out. All money is integer cents. Today's snapshot.
//
// Held = isSealedHeld() in lib/sealedView.ts (status held OR listed; listed
// is still on hand). Flip it there and the board, the "N units" count and
// the Inventory total all follow.
//
// PC units: a held pc unit counts like any other held unit in the board and
// in the Inventory total. Its intent is always null (schema 028), so in the
// HOLD / SELL split it lands in "unset".
//
// Missing values
//   * COST BASIS sums the known acquisition_costs of held units.
//   * EST VALUE sums only units that have an est_value (never a stand-in $0).
//   * UNREALIZED = (sum est) - (sum cost) over ONLY held units with BOTH an
//     est_value and a cost: a unit with no estimate never reads as a loss,
//     and a unit with an estimate but no cost is left out of both sides so a
//     missing cost is never compared as $0. % = that gap / those units' cost.
//   * The split bar and the Inventory total value each unit at est_value,
//     falling back to cost; a unit with neither adds 0 and is counted in
//     the "missing est." chip.

import { isSealedHeld, sealedMoney, sealedUnitValueCents } from "@/lib/sealedView";
import { segmentWidths } from "./inventoryBoard";

export type SealedBoardUnit = {
  id: number;
  status: string;
  category: string | null;
  intent: string | null;
  /** cents; null = unknown cost */
  acquisition_cost: number | null;
  /** cents; null = no estimate (never $0) */
  est_value: number | null;
};

export type SealedIntentKey = "hold" | "sell" | "unset";
export const SEALED_INTENTS: readonly SealedIntentKey[] = ["hold", "sell", "unset"];

export type SealedBoardModel = {
  /** Held units (held + listed). The board is hidden when 0. */
  units: number;
  costCents: number;
  /** Units with a known cost (COST BASIS covers these). */
  withCost: number;
  /** null when every held unit is missing est ("—"). */
  estCents: number | null;
  /** null when no held unit has both an est and a cost ("—"). */
  unrealized: { cents: number; units: number; costCents: number; pct: number | null } | null;
  missingEst: number;
  /** HOLD / SELL / unset, valued est-or-cost; widths via segmentWidths. */
  split: { key: SealedIntentKey; valueCents: number; units: number; widthPct: number }[];
  /** Sum of est-or-cost over held units: what the Inventory total adds. */
  valueCents: number;
};

export function buildSealedBoard(units: SealedBoardUnit[]): SealedBoardModel {
  const held = units.filter(isSealedHeld);
  const m = sealedMoney(held);
  const by = new Map<SealedIntentKey, { valueCents: number; units: number }>(
    SEALED_INTENTS.map((k) => [k, { valueCents: 0, units: 0 }]),
  );
  for (const u of held) {
    const k: SealedIntentKey = u.intent === "hold" ? "hold" : u.intent === "sell" ? "sell" : "unset";
    const b = by.get(k)!;
    b.units++;
    b.valueCents += sealedUnitValueCents(u);
  }
  const widths = segmentWidths(SEALED_INTENTS.map((k) => by.get(k)!.valueCents));
  return {
    units: m.units,
    costCents: m.costCents,
    withCost: held.filter((u) => u.acquisition_cost != null).length,
    estCents: m.estCents,
    unrealized: m.gap
      ? { ...m.gap, pct: m.gap.costCents > 0 ? m.gap.cents / m.gap.costCents : null }
      : null,
    missingEst: m.missingEst,
    split: SEALED_INTENTS.map((k, i) => ({ key: k, ...by.get(k)!, widthPct: widths[i] })),
    valueCents: held.reduce((s, u) => s + sealedUnitValueCents(u), 0),
  };
}

/**
 * Legend keys under the split bar: HOLD and SELL always, UNSET only when its
 * value (est, falling back to cost, like the bar) is non-zero.
 */
export function sealedLegendKeys(m: Pick<SealedBoardModel, "split">): SealedBoardModel["split"] {
  return m.split.filter((s) => s.key !== "unset" || s.valueCents !== 0);
}

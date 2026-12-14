// Read-only Sealed view (/inventory?view=sealed, Daisy's sealed spec §1) and
// the shared "held" rule the dashboard uses (lib/dashboard/sealedBoard.ts).
// Pure: rows in, plain data out. All money is integer cents. No database
// access and no writes; the page reads sealed_products with the signed-in
// user's session (RLS) and hands the rows here.
//
// Client-safe on purpose (the Sealed tab filters in the browser), so it does
// not import lib/dashboard/load.ts (server-only). centsOrNull below is the
// same rule as load.ts's toCentsOrNull; a test pins the two together.

import {
  groupByLot,
  isOnHand,
  type SealedProduct,
  type SealedProductCategory,
  type SealedProductIntent,
  type SealedProductStatus,
  type SealedProductType,
} from "@/lib/sealedProducts";
import { sealedProductKey } from "@/lib/sealed-images/key";

// ------------------------------------------------------------- held rule
/**
 * THE "held" predicate for sealed units, used by the Sealed tab's summary
 * strip and "SEALED n" count, the dashboard SEALED · HELD board, and the
 * Sealed segment of the dashboard Inventory total.
 *
 * Held = status 'held' OR 'listed'. A listed unit is still on the shelf (it
 * has not sold), so it counts as held stock. To count only status 'held',
 * flip this one line to `u.status === "held"`; every figure follows.
 *
 * Category is deliberately NOT checked: a pc unit that is held counts like
 * any other held unit (its intent is always null, so it shows as "unset" in
 * the intent split). Unlike sealedTotals() / the sealed_inventory view,
 * which are business-only.
 */
export const isSealedHeld = (u: { status: string }): boolean => isOnHand(u as Pick<SealedProduct, "status">);

/**
 * Value of one held unit for the dashboard total and the intent split bar:
 * est_value, falling back to acquisition_cost when there is no estimate. A
 * unit with neither contributes 0 (it is still counted as "missing est.").
 */
export function sealedUnitValueCents(u: { est_value: number | null; acquisition_cost: number | null }): number {
  return u.est_value ?? u.acquisition_cost ?? 0;
}

/** Held sealed rolled up for the dashboard Inventory board (see sealedHeldValue). */
export type SealedHeldValue = {
  /** Sum of est_value, else cost, else 0 over held units (the Sealed segment). */
  valueCents: number;
  /** Held units (held + listed). */
  units: number;
  /** Held units with no est_value (cost fallback or 0). */
  missingEst: number;
  /**
   * The part of valueCents counted at cost: acquisition_cost summed over held
   * units with no est_value (a unit with neither adds 0). The Inventory
   * board's "12 units · $125.00 at cost" sub-line.
   */
  atCostCents: number;
  /** Known acquisition_cost over held units, and how many have one. */
  knownCostCents: number;
  withCost: number;
  /** sum(est - cost) over held units with BOTH, and how many. */
  gapCents: number;
  gapUnits: number;
};

/**
 * Held sealed for the dashboard Inventory board's headline total and its
 * Sealed segment: each held unit valued est_value, else cost, else 0 (a unit
 * with no estimate is still counted in missingEst). Also the sealed side of
 * the board's known cost and vs-cost gap.
 */
export function sealedHeldValue(
  units: { status: string; est_value: number | null; acquisition_cost: number | null }[],
): SealedHeldValue {
  const r: SealedHeldValue = {
    valueCents: 0,
    units: 0,
    missingEst: 0,
    atCostCents: 0,
    knownCostCents: 0,
    withCost: 0,
    gapCents: 0,
    gapUnits: 0,
  };
  for (const u of units) {
    if (!isSealedHeld(u)) continue;
    r.units++;
    r.valueCents += sealedUnitValueCents(u);
    if (u.est_value == null) {
      r.missingEst++;
      r.atCostCents += u.acquisition_cost ?? 0;
    }
    if (u.acquisition_cost != null) {
      r.withCost++;
      r.knownCostCents += u.acquisition_cost;
      if (u.est_value != null) {
        r.gapUnits++;
        r.gapCents += u.est_value - u.acquisition_cost;
      }
    }
  }
  return r;
}

// ------------------------------------------------------------- normalize
/** A sealed_products row for the Sealed tab, money in integer cents. */
export type SealedViewUnit = {
  id: number;
  lot_id: string | null;
  product_name: string;
  year: string | null;
  manufacturer: string | null;
  sport: string | null;
  product_type: SealedProductType;
  category: SealedProductCategory;
  intent: SealedProductIntent | null;
  status: SealedProductStatus;
  /** cents; null = unknown cost, never $0 */
  acquisition_cost: number | null;
  acquired_on: string | null;
  /** cents; null = no estimate, never $0 */
  est_value: number | null;
  est_value_source: string | null;
  est_valued_on: string | null;
  location: string | null;
  notes: string | null;
  /** cents; the asking price when listed */
  list_price: number | null;
  // For the edit form (lib/sealedEdit.ts); null when not listed / sold / opened.
  list_channel: string | null;
  listed_on: string | null;
  sale_transaction_id: number | null;
  exited_on: string | null;
  opened_on: string | null;
  /** schema/034: generated sealed_product_key(product_name); the photo key. */
  product_key: string;
  /** schema/034: hides the lot's STOCK photo when every unit has it. */
  hide_stock_image: boolean;
};

/** Columns the Sealed tab selects. Never user_id / search_text. */
export const SEALED_VIEW_COLUMNS =
  "id, lot_id, product_name, year, manufacturer, sport, product_type, category, intent, status, acquisition_cost, acquired_on, est_value, est_value_source, est_valued_on, location, notes, list_price, list_channel, listed_on, sale_transaction_id, exited_on, opened_on, product_key, hide_stock_image";

/** Same rule as toCentsOrNull in lib/dashboard/load.ts. */
export function centsOrNull(v: unknown): number | null {
  return v == null || v === "" ? null : Math.round(Number(v) * 100);
}

export function normalizeSealedUnit(r: Record<string, unknown>): SealedViewUnit {
  const s = (v: unknown) => (v == null || v === "" ? null : String(v));
  return {
    id: Number(r.id),
    lot_id: s(r.lot_id),
    product_name: String(r.product_name ?? ""),
    year: s(r.year),
    manufacturer: s(r.manufacturer),
    sport: s(r.sport),
    product_type: String(r.product_type ?? "other") as SealedProductType,
    category: (r.category === "pc" ? "pc" : "business") as SealedProductCategory,
    intent: r.intent === "hold" || r.intent === "sell" ? r.intent : null,
    status: String(r.status) as SealedProductStatus,
    acquisition_cost: centsOrNull(r.acquisition_cost),
    acquired_on: s(r.acquired_on),
    est_value: centsOrNull(r.est_value),
    est_value_source: s(r.est_value_source),
    est_valued_on: s(r.est_valued_on),
    location: s(r.location),
    notes: s(r.notes),
    list_price: centsOrNull(r.list_price),
    list_channel: s(r.list_channel),
    listed_on: s(r.listed_on),
    sale_transaction_id: r.sale_transaction_id == null ? null : Number(r.sale_transaction_id),
    exited_on: s(r.exited_on),
    opened_on: s(r.opened_on),
    product_key: r.product_key == null ? sealedProductKey(String(r.product_name ?? "")) : String(r.product_key),
    hide_stock_image: r.hide_stock_image === true,
  };
}

// ------------------------------------------------------------ URL params
type Param = string | string[] | undefined;
const first = (v: Param) => (Array.isArray(v) ? v[0] : v);

/**
 * ?view=sealed opens the Sealed tab (Cards stays the default). With it,
 * ?est=missing (the dashboard chip) narrows to held units with no est_value.
 */
export function parseInventoryView(params: { view?: Param; est?: Param }): {
  view: "cards" | "sealed";
  missingEst: boolean;
} {
  const view = first(params.view) === "sealed" ? "sealed" : "cards";
  return { view, missingEst: view === "sealed" && first(params.est) === "missing" };
}

export const SEALED_HREF = "/inventory?view=sealed";
export const SEALED_MISSING_EST_HREF = "/inventory?view=sealed&est=missing";

// --------------------------------------------------------------- filters
export const SEALED_STATUSES: readonly SealedProductStatus[] = ["held", "listed", "sold", "opened"];
export type SealedFilters = {
  status: "all" | SealedProductStatus;
  /** "unset" = intent null (includes every pc unit). */
  intent: "all" | SealedProductIntent | "unset";
  category: "all" | SealedProductCategory;
  /** "all", or a sport exactly as stored; "" = units with no sport. */
  sport: string;
};
export const NO_SEALED_FILTERS: SealedFilters = { status: "all", intent: "all", category: "all", sport: "all" };

export function hasSealedFilters(f: SealedFilters, missingEst = false): boolean {
  return missingEst || f.status !== "all" || f.intent !== "all" || f.category !== "all" || f.sport !== "all";
}

/** Distinct sports, sorted; "" (no sport) last when present. */
export function sealedSportOptions(units: Pick<SealedViewUnit, "sport">[]): string[] {
  const set = new Set(units.map((u) => u.sport ?? ""));
  const named = [...set].filter((s) => s !== "").sort((a, b) => a.localeCompare(b));
  return set.has("") ? [...named, ""] : named;
}

export function filterSealed<U extends SealedViewUnit>(units: U[], f: SealedFilters, missingEst = false): U[] {
  return units.filter((u) => {
    if (missingEst && !(isSealedHeld(u) && u.est_value == null)) return false;
    if (f.status !== "all" && u.status !== f.status) return false;
    if (f.intent !== "all" && (u.intent ?? "unset") !== f.intent) return false;
    if (f.category !== "all" && u.category !== f.category) return false;
    if (f.sport !== "all" && (u.sport ?? "") !== f.sport) return false;
    return true;
  });
}

// --------------------------------------------------------------- summary
export type SealedMoney = {
  /** Held units in scope. */
  units: number;
  /** Known acquisition cost over held units (missing costs are not $0). */
  costCents: number;
  /** Sum of est_value over held units that have one; null when none do. */
  estCents: number | null;
  /**
   * est - cost over ONLY held units with both, so a missing estimate never
   * reads as a loss and a missing cost never reads as $0. null when no held
   * unit has both.
   */
  gap: { cents: number; units: number; costCents: number } | null;
  /** Held units with no est_value. */
  missingEst: number;
};

/** Money over the held units of `units` (opened / sold excluded). */
export function sealedMoney(
  units: { status: string; acquisition_cost: number | null; est_value: number | null }[],
): SealedMoney {
  let n = 0;
  let cost = 0;
  let est: number | null = null;
  let gap = 0;
  let gapUnits = 0;
  let gapCost = 0;
  let missing = 0;
  for (const u of units) {
    if (!isSealedHeld(u)) continue;
    n++;
    if (u.acquisition_cost != null) cost += u.acquisition_cost;
    if (u.est_value == null) {
      missing++;
      continue;
    }
    est = (est ?? 0) + u.est_value;
    if (u.acquisition_cost != null) {
      gapUnits++;
      gapCost += u.acquisition_cost;
      gap += u.est_value - u.acquisition_cost;
    }
  }
  return {
    units: n,
    costCents: cost,
    estCents: est,
    gap: gapUnits > 0 ? { cents: gap, units: gapUnits, costCents: gapCost } : null,
    missingEst: missing,
  };
}

// ---------------------------------------------------------------- groups
const isLive = (u: Pick<SealedViewUnit, "status">) => isSealedHeld(u);

/** Held / listed first, then est_value high to low (no est last), then id. */
export function compareSealedUnits(a: SealedViewUnit, b: SealedViewUnit): number {
  const live = Number(isLive(b)) - Number(isLive(a));
  if (live !== 0) return live;
  const ea = a.est_value ?? -1;
  const eb = b.est_value ?? -1;
  if (ea !== eb) return eb - ea;
  return a.id - b.id;
}

export type SealedRow = SealedViewUnit & {
  /** 1-based position in its lot after sorting. */
  index: number;
  /** Opened / sold: rendered at the bottom, dimmed. */
  dim: boolean;
};

export type SealedGroup = {
  /** lot_id, or `unit-{id}` for a standalone unit. */
  key: string;
  /**
   * "lot" = 2+ units; "single" = qty 1 (a lot of one or no lot_id). Both render
   * as the same collapsible header + unit rows; "single" only drops the "× N",
   * starts collapsed, and its one pencil (on the header) is the combined form.
   */
  kind: "lot" | "single";
  lot_id: string | null;
  product_name: string;
  /** "2025 · Panini · Basketball" (year · manufacturer · sport, blanks skipped). */
  subline: string;
  product_type: SealedProductType;
  rows: SealedRow[];
  /** Units in the lot (all statuses): the "× N". */
  count: number;
  /** Money over the lot's held units. */
  money: SealedMoney;
  /** Every unit is opened / sold. */
  dim: boolean;
  /**
   * Always false: Johnny (Dec 14 2026) wants every sealed card collapsed by
   * default, lots of 2-3 units included. This departs from Daisy's spec (lots
   * of <= 3 units expanded by default). Kept as the seed for the per-group
   * toggle in SealedInventory (openMap[key] ?? defaultOpen).
   */
  defaultOpen: boolean;
};

export function sealedSubline(u: Pick<SealedViewUnit, "year" | "manufacturer" | "sport">): string {
  return [u.year, u.manufacturer, u.sport].filter((v) => v != null && v !== "").join(" · ");
}

/**
 * Lot groups for the Sealed tab. A lot of one and a unit with no lot_id are
 * both "single" (same header + unit row as a lot). Every group starts
 * collapsed (Johnny, Dec 14 2026). Units sort live-first then est desc; groups
 * sort live-first, then by their best unit's est (desc), then by id, so
 * fully opened / sold lots sink to the bottom.
 */
export function buildSealedGroups(units: SealedViewUnit[]): SealedGroup[] {
  const groups = groupByLot(units).map((lot): SealedGroup => {
    const sorted = [...lot.units].sort(compareSealedUnits);
    const head = sorted[0];
    const rows = sorted.map((u, i) => ({ ...u, index: i + 1, dim: !isLive(u) }));
    return {
      key: lot.lot_id ?? `unit-${head.id}`,
      kind: rows.length > 1 ? "lot" : "single",
      lot_id: lot.lot_id,
      product_name: head.product_name,
      subline: sealedSubline(head),
      product_type: head.product_type,
      rows,
      count: rows.length,
      money: sealedMoney(rows),
      dim: lot.on_hand === 0,
      defaultOpen: false,
    };
  });
  return groups.sort((a, b) => {
    const live = Number(a.dim) - Number(b.dim);
    if (live !== 0) return live;
    return compareSealedUnits(a.rows[0], b.rows[0]);
  });
}

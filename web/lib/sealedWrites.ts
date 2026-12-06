// Sealed product writes (schema/028 sealed_products). The data layer: every
// function takes a SupabaseClient, so the server actions
// (app/(app)/inventory/sealedActions.ts) pass the signed-in user's session
// client, a script passes its own signed-in client, and the tests pass a fake.
// Never a service-role client: RLS (own_sealed_products) is the access model.
//
// Validation is lib/sealedEdit.ts (pure, shared with the form). Cash only
// moves through the 028 functions: sell_sealed_lot / sell_sealed_product
// write the sale row and flip status in one transaction; open_sealed_product
// writes no cash. Deleting a unit never deletes a transactions row.

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  centsToMoney,
  mapSealedWriteError,
  moneyToCents,
  pacificToday,
  validateSealedAdd,
  validateSealedLotPatch,
  validateSealedLotSale,
  validateSealedUnitPatch,
  type CurrentLotUnit,
  type DbError,
  type SealedFail,
  type SealedResult,
} from "@/lib/sealedEdit";
import { SEALED_VIEW_COLUMNS, normalizeSealedUnit, type SealedViewUnit } from "@/lib/sealedView";
import { cleanupOrphanUploads } from "@/lib/sealed-images/objects";

const TABLE = "sealed_products";
type Row = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(err: DbError, fields: readonly string[] = []): SealedFail {
  const m = mapSealedWriteError(err, fields);
  return m.field ? { ok: false, errors: { [m.field]: m.message } } : { ok: false, error: m.message };
}

const validId = (id: unknown): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0;

// ------------------------------------------------------------------ reads

/** One unit with every column the edit form needs (money in cents). */
export async function loadSealedUnit(client: SupabaseClient, id: number): Promise<SealedViewUnit | null> {
  if (!validId(id)) return null;
  const { data, error } = await client.from(TABLE).select(SEALED_VIEW_COLUMNS).eq("id", id).maybeSingle();
  if (error) throw new Error(`${TABLE}: ${error.message}`);
  return data ? normalizeSealedUnit(data as unknown as Row) : null;
}

/** Every unit of a lot, lowest id first (money in cents). Empty = unknown lot. */
export async function loadSealedLot(client: SupabaseClient, lotId: string): Promise<SealedViewUnit[]> {
  if (!UUID_RE.test(lotId)) return [];
  const { data, error } = await client.from(TABLE).select(SEALED_VIEW_COLUMNS).eq("lot_id", lotId).order("id", { ascending: true });
  if (error) throw new Error(`${TABLE}: ${error.message}`);
  return ((data ?? []) as unknown as Row[]).map(normalizeSealedUnit);
}

async function rawLot(client: SupabaseClient, lotId: string) {
  return client.from(TABLE).select(SEALED_VIEW_COLUMNS).eq("lot_id", lotId).order("id", { ascending: true });
}

// ----------------------------------------------------------------- create

export type CreateSealedResult = SealedResult<{
  lot_id: string;
  units: SealedViewUnit[];
  /** The one sale row, when the lot was entered as sold. */
  sale_transaction_id: number | null;
}>;

/**
 * "Bought N of this": ONE insert of N rows sharing a fresh lot_id (a single
 * unit gets a lot_id too). Entered as sold: inserted held, then ONE
 * sell_sealed_lot call writes one sale row with qty N for N × sold_price
 * (exact cents). If that call fails, the just-inserted rows are deleted.
 */
export async function createSealedLot(
  client: SupabaseClient,
  input: unknown,
  today: string = pacificToday(),
): Promise<CreateSealedResult> {
  const r = validateSealedAdd(input, today);
  if (!r.ok) return { ok: false, errors: r.errors };
  const v = r.value;
  const lotId = crypto.randomUUID();

  const row: Row = {
    lot_id: lotId,
    product_name: v.product_name,
    year: v.year,
    manufacturer: v.manufacturer,
    sport: v.sport,
    product_type: v.product_type,
    category: v.category,
    intent: v.intent,
    acquisition_cost: v.cost_per_unit,
    acquired_on: v.acquired_on,
    location: v.location,
    notes: v.notes,
    est_value: v.est_value,
    est_value_source: v.est_value == null ? null : "manual",
    est_valued_on: v.est_value == null ? null : today,
    // sold goes in held; sell_sealed_lot flips it with the sale row.
    status: v.status === "sold" ? "held" : v.status,
  };
  if (v.status === "listed") {
    row.list_price = v.list_price;
    row.listed_on = v.listed_on;
    row.list_channel = v.list_channel;
  }
  if (v.status === "opened") row.opened_on = v.opened_on;

  const rows = Array.from({ length: v.qty }, () => ({ ...row }));
  const ins = await client.from(TABLE).insert(rows).select(SEALED_VIEW_COLUMNS);
  if (ins.error) return fail(ins.error, Object.keys(row));
  const inserted = ((ins.data ?? []) as unknown as Row[]).map(normalizeSealedUnit);

  if (v.status !== "sold") {
    return { ok: true, lot_id: lotId, units: inserted, sale_transaction_id: null };
  }

  const sale = await client.rpc("sell_sealed_lot", {
    p_lot_id: lotId,
    p_qty: v.qty,
    p_item_amount: centsToMoney(v.qty * moneyToCents(v.sold_price!)),
    p_platform: v.sold_platform,
    p_occurred_on: v.sold_on,
  });
  if (sale.error) {
    // Compensate: the sale didn't happen, so the units must not exist either.
    const ids = inserted.map((u) => u.id);
    const del = await client.from(TABLE).delete().in("id", ids);
    const m = mapSealedWriteError(sale.error, ["sold_price"]);
    const cleanup = del.error ? ` The ${ids.length} unit(s) were added but could not be removed: ${del.error.message}` : "";
    return { ok: false, error: `Couldn't record the sale: ${m.message}${cleanup}` };
  }
  const units = await loadSealedLot(client, lotId);
  return { ok: true, lot_id: lotId, units, sale_transaction_id: Number(sale.data) };
}

// ------------------------------------------------------------ unit edit

export type UpdateSealedUnitResult = SealedResult<{ unit: SealedViewUnit }>;

/**
 * Edits one unit. Reads it first (the cross-field rules need its status,
 * category and acquired_on), writes only columns that change, then runs the
 * sell / open RPC when the status moves to sold / opened.
 */
export async function updateSealedUnit(
  client: SupabaseClient,
  id: number,
  patch: unknown,
  today: string = pacificToday(),
): Promise<UpdateSealedUnitResult> {
  if (!validId(id)) return { ok: false, error: "Unit not found." };
  const cur = await client.from(TABLE).select(SEALED_VIEW_COLUMNS).eq("id", id).maybeSingle();
  if (cur.error) return { ok: false, error: cur.error.message };
  if (!cur.data) return { ok: false, error: "Unit not found." };
  const current = cur.data as unknown as Row;

  const r = validateSealedUnitPatch(patch, today, {
    status: String(current.status),
    category: String(current.category),
    intent: (current.intent as string | null) ?? null,
    acquired_on: (current.acquired_on as string | null) ?? null,
    est_value: current.est_value as string | null,
    location: current.location as string | null,
    notes: current.notes as string | null,
    list_price: current.list_price as string | null,
    listed_on: current.listed_on as string | null,
    list_channel: current.list_channel as string | null,
  });
  if (!r.ok) return { ok: false, errors: r.errors };
  const keys = Object.keys(r.update);
  if (keys.length === 0 && !r.action) return { ok: false, error: "Nothing changed." };

  if (keys.length) {
    const up = await client.from(TABLE).update(r.update).eq("id", id).select("id").maybeSingle();
    if (up.error) return fail(up.error, keys);
    if (!up.data) return { ok: false, error: "Unit not found." };
  }

  if (r.action) {
    const call =
      r.action.kind === "sell"
        ? client.rpc("sell_sealed_product", {
            p_id: id,
            p_item_amount: r.action.price,
            p_platform: r.action.platform,
            p_occurred_on: r.action.on,
          })
        : client.rpc("open_sealed_product", { p_id: id, p_opened_on: r.action.on });
    const res = await call;
    if (res.error) {
      const m = mapSealedWriteError(res.error, [r.action.kind === "sell" ? "sold_price" : "opened_on"]);
      const saved = keys.length ? " Your other changes were saved." : "";
      return m.field && !saved
        ? { ok: false, errors: { [m.field]: m.message } }
        : { ok: false, error: `${m.message}${saved}` };
    }
  }

  const unit = await loadSealedUnit(client, id);
  if (!unit) return { ok: false, error: "Unit not found." };
  return { ok: true, unit };
}

// ------------------------------------------------------------- lot edit

export type UpdateSealedLotResult = SealedResult<{ units: SealedViewUnit[]; added: number }>;

/**
 * Edits every unit of a lot in ONE update (only columns that change; sold
 * units included, since cost feeds profit), then inserts `add_units` new
 * held units copying the lot's fields.
 */
export async function updateSealedLot(
  client: SupabaseClient,
  lotId: string,
  patch: unknown,
  today: string = pacificToday(),
): Promise<UpdateSealedLotResult> {
  if (typeof lotId !== "string" || !UUID_RE.test(lotId)) return { ok: false, error: "Lot not found." };
  const cur = await rawLot(client, lotId);
  if (cur.error) return { ok: false, error: cur.error.message };
  const rows = (cur.data ?? []) as unknown as Row[];
  if (rows.length === 0) return { ok: false, error: "Lot not found." };

  const units = rows.map((x) => ({ ...x, id: Number(x.id) }) as unknown as CurrentLotUnit);
  const r = validateSealedLotPatch(patch, today, units);
  if (!r.ok) return { ok: false, errors: r.errors };
  const keys = Object.keys(r.update);
  if (keys.length === 0 && r.addUnits === 0) return { ok: false, error: "Nothing changed." };

  if (keys.length) {
    const up = await client.from(TABLE).update(r.update).eq("lot_id", lotId).select("id");
    if (up.error) return fail(up.error, keys.map((k) => (k === "acquisition_cost" ? "cost_per_unit" : k)));
  }

  if (r.addUnits > 0) {
    const head = { ...units[0], ...r.update };
    const extra: Row = {
      lot_id: lotId,
      product_name: head.product_name,
      year: head.year,
      manufacturer: head.manufacturer,
      sport: head.sport,
      product_type: head.product_type,
      category: head.category,
      intent: null,
      acquisition_cost: head.acquisition_cost,
      acquired_on: head.acquired_on,
      location: head.location,
      // schema/034: a new unit joins the lot's hide-stock state.
      hide_stock_image: head.hide_stock_image ?? false,
      status: "held",
      est_value: null,
      notes: null,
    };
    const ins = await client.from(TABLE).insert(Array.from({ length: r.addUnits }, () => ({ ...extra }))).select("id");
    if (ins.error) {
      const m = mapSealedWriteError(ins.error, ["add_units"]);
      return { ok: false, error: `${keys.length ? "Lot updated, but " : ""}couldn't add units: ${m.message}` };
    }
  }

  return { ok: true, units: await loadSealedLot(client, lotId), added: r.addUnits };
}

// -------------------------------------------------------------- lot sale

export type SellSealedLotResult = SealedResult<{ sale_transaction_id: number; units: SealedViewUnit[] }>;

/**
 * Sells N on-hand units of a lot (default: all of them) as ONE sale row via
 * sell_sealed_lot: qty N, item_amount = N × per-unit price in exact cents.
 */
export async function sellSealedLot(
  client: SupabaseClient,
  lotId: string,
  input: unknown,
  today: string = pacificToday(),
): Promise<SellSealedLotResult> {
  if (typeof lotId !== "string" || !UUID_RE.test(lotId)) return { ok: false, error: "Lot not found." };
  const cur = await rawLot(client, lotId);
  if (cur.error) return { ok: false, error: cur.error.message };
  const rows = (cur.data ?? []) as unknown as Row[];
  if (rows.length === 0) return { ok: false, error: "Lot not found." };
  const r = validateSealedLotSale(
    input,
    today,
    rows.map((x) => ({ status: String(x.status), category: String(x.category), acquired_on: (x.acquired_on as string | null) ?? null })),
  );
  if (!r.ok) return { ok: false, errors: r.errors };
  const sale = await client.rpc("sell_sealed_lot", {
    p_lot_id: lotId,
    p_qty: r.value.qty,
    p_item_amount: r.value.item_amount,
    p_platform: r.value.sold_platform,
    p_occurred_on: r.value.sold_on,
  });
  if (sale.error) return fail(sale.error, ["sold_price"]);
  return { ok: true, sale_transaction_id: Number(sale.data), units: await loadSealedLot(client, lotId) };
}

// ---------------------------------------------------------------- delete

export type DeleteSealedResult = SealedResult<{ deleted: number; hadSold: boolean }>;

/**
 * Deletes sealed_products rows ONLY. A sold unit's sale row stays in
 * transactions (FK is on delete set null): that cash really moved. The sale
 * then has no linked cost and reads as "missing cost" in profit. hadSold
 * tells the UI to warn about exactly that. See docs/DECISIONS.md.
 * The only other write: when no unit of a product is left, its owner photo
 * (sealed_images source='upload' + objects) is removed; stock photos stay.
 */
async function deleteWhere(client: SupabaseClient, column: "id" | "lot_id", value: number | string): Promise<DeleteSealedResult> {
  const { data, error } = await client.from(TABLE).delete().eq(column, value).select("id, status, product_key");
  if (error) return fail(error);
  const rows = (data ?? []) as Row[];
  if (rows.length === 0) return { ok: false, error: column === "id" ? "Unit not found." : "Lot not found." };
  // schema/034: the last unit of a product takes its OWNER photo with it
  // (stock stays). Best effort: never fails the delete.
  await cleanupOrphanUploads(client, rows.map((x) => (x.product_key == null ? null : String(x.product_key))));
  return { ok: true, deleted: rows.length, hadSold: rows.some((x) => x.status === "sold") };
}

export async function deleteSealedUnit(client: SupabaseClient, id: number): Promise<DeleteSealedResult> {
  if (!validId(id)) return { ok: false, error: "Unit not found." };
  return deleteWhere(client, "id", id);
}

export async function deleteSealedLot(client: SupabaseClient, lotId: string): Promise<DeleteSealedResult> {
  if (typeof lotId !== "string" || !UUID_RE.test(lotId)) return { ok: false, error: "Lot not found." };
  return deleteWhere(client, "lot_id", lotId);
}

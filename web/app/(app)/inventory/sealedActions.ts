"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import {
  createSealedLot,
  deleteSealedLot,
  deleteSealedUnit,
  sellSealedLot,
  updateSealedLot,
  updateSealedUnit,
  type CreateSealedResult,
  type DeleteSealedResult,
  type SellSealedLotResult,
  type UpdateSealedLotResult,
  type UpdateSealedUnitResult,
} from "@/lib/sealedWrites";
import { setHideStock } from "@/lib/sealed-images/store";

// The /inventory Sealed tab's writes. Thin wrappers: the signed-in user's
// session client only (RLS is the access model; no service-role client), the
// data layer in lib/sealedWrites.ts, validation in lib/sealedEdit.ts. Result
// types live in lib/ because a "use server" file may export functions only.

async function sessionClient() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user ? supabase : null;
}

function revalidate(ok: boolean) {
  if (!ok) return;
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
}

const SIGN_IN = { ok: false as const, error: "Sign in again." };

export async function createSealed(input: unknown): Promise<CreateSealedResult> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  const r = await createSealedLot(client, input);
  revalidate(r.ok);
  return r;
}

export async function updateSealedUnitAction(id: number, patch: unknown): Promise<UpdateSealedUnitResult> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  const r = await updateSealedUnit(client, id, patch);
  revalidate(r.ok);
  return r;
}

export async function updateSealedLotAction(lotId: string, patch: unknown): Promise<UpdateSealedLotResult> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  const r = await updateSealedLot(client, lotId, patch);
  revalidate(r.ok);
  return r;
}

export async function sellSealedLotAction(lotId: string, input: unknown): Promise<SellSealedLotResult> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  const r = await sellSealedLot(client, lotId, input);
  revalidate(r.ok);
  return r;
}

export async function deleteSealedUnitAction(id: number): Promise<DeleteSealedResult> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  const r = await deleteSealedUnit(client, id);
  revalidate(r.ok);
  return r;
}

export async function deleteSealedLotAction(lotId: string): Promise<DeleteSealedResult> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  const r = await deleteSealedLot(client, lotId);
  revalidate(r.ok);
  return r;
}

/**
 * Hide / show a lot's STOCK photo (schema/034), immediately and apart from
 * the editor's Save. A lot goes through the lot update path (every unit);
 * a legacy unit with no lot_id is addressed by id. Never hides an upload.
 */
export async function setSealedHideStockAction(
  target: { lotId: string } | { unitIds: number[] },
  hidden: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const client = await sessionClient();
  if (!client) return SIGN_IN;
  if (typeof hidden !== "boolean") return { ok: false, error: "Hide stock photo must be true or false." };
  const t =
    target && typeof target === "object" && "lotId" in target && typeof target.lotId === "string"
      ? { lotId: target.lotId }
      : { unitIds: Array.isArray((target as { unitIds?: unknown })?.unitIds) ? (target as { unitIds: unknown[] }).unitIds.map(Number) : [] };
  const r = await setHideStock(client, t, hidden);
  revalidate(r.ok);
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

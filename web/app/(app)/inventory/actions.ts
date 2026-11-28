"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import {
  CARD_COLUMNS,
  FORM_ERROR,
  cleanLocationName,
  isMissingTable,
  mapCardWriteError,
  pacificToday,
  validateCardPatch,
  type AddLocationResult,
  type UpdateCardResult,
} from "@/lib/cardEdit";
import type { Card } from "@/components/CardInventory";

// The /inventory card editor's writes. Signed-in user's session only (RLS is
// the access model); no service-role client. All validation lives in
// lib/cardEdit.ts so the form and this action agree.

// Edits one card by id. Only the fields in the patch are written; status,
// sku, user_id and sale fields are never editable here.
export async function updateCard(
  id: number,
  patch: unknown,
): Promise<UpdateCardResult<Card>> {
  if (!Number.isSafeInteger(id) || id <= 0) return { ok: false, error: "Card not found." };

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Sign in again." };

  // The stored values the cross-field rules check against (grade needs a
  // grader, PC has no intent, a listed card can't become PC).
  const { data: current, error: readError } = await supabase
    .from("cards")
    .select("id, status, category, intent, grader, grade, cert_number")
    .eq("id", id)
    .maybeSingle();
  if (readError) return { ok: false, error: readError.message };
  if (!current) return { ok: false, error: "Card not found." };

  const result = validateCardPatch(patch, pacificToday(), current);
  if (!result.ok) return { ok: false, errors: result.errors };
  const keys = Object.keys(result.update);
  if (keys.length === 0) return { ok: false, error: "Nothing changed." };

  const { data: card, error } = await supabase
    .from("cards")
    .update(result.update)
    .eq("id", id)
    .select(CARD_COLUMNS)
    .maybeSingle();
  if (error) {
    const mapped = mapCardWriteError(error, keys);
    return { ok: false, errors: { [mapped.field ?? FORM_ERROR]: mapped.message } };
  }
  if (!card) return { ok: false, error: "Card not found." };

  revalidatePath("/inventory");
  revalidatePath("/dashboard");
  return { ok: true, card: card as unknown as Card };
}

// Adds a spot to the Location pick-list, deduped ignoring case (an existing
// spelling wins). Before schema/029 is applied the table is absent: the
// cleaned name comes back unpersisted and reaches the database as the card's
// location on Save.
export async function addLocation(name: string): Promise<AddLocationResult> {
  const clean = cleanLocationName(name);
  if (!clean.ok) return clean;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, error: "Sign in again." };

  const existing = await supabase.from("inventory_locations").select("name");
  if (existing.error) {
    if (isMissingTable(existing.error)) return { ok: true, name: clean.name, persisted: false };
    return { ok: false, error: existing.error.message };
  }
  const key = clean.name.toLowerCase();
  const match = (existing.data ?? []).find((r) => String(r.name).toLowerCase() === key);
  if (match) return { ok: true, name: String(match.name), persisted: true };

  const { data, error } = await supabase
    .from("inventory_locations")
    .insert({ name: clean.name })
    .select("name")
    .single();
  if (error) {
    if (isMissingTable(error)) return { ok: true, name: clean.name, persisted: false };
    // Lost a race with another tab: the spot exists now, under that spelling.
    if (error.code === "23505") return { ok: true, name: clean.name, persisted: true };
    return { ok: false, error: error.message };
  }

  revalidatePath("/inventory");
  return { ok: true, name: String(data.name), persisted: true };
}

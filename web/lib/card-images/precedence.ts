// Which image to show / list for a card side (Johnny, 2026-12-01). Pure.
//
//   1. An owner upload for that side wins (override).
//   2. Else the PSA scan for that side — only if the card has a cert number.
//      Slabs default to PSA; raw cards are owner uploads only.
//   3. Else the side is missing.
//
// schema/033's card_primary_images view applies the same rule in SQL; keep
// the two in step.

import type { CardImageRow, Side } from "./constants";

type Pickable = Pick<CardImageRow, "side" | "source">;

export function hasCert(card: { cert_number?: string | null }): boolean {
  return !!card.cert_number && card.cert_number.trim() !== "";
}

export function pickSide<T extends Pickable>(rows: readonly T[], side: Side, cardHasCert: boolean): T | null {
  const upload = rows.find((r) => r.side === side && r.source === "upload");
  if (upload) return upload;
  if (!cardHasCert) return null;
  return rows.find((r) => r.side === side && r.source === "psa") ?? null;
}

export function primaryImages<T extends Pickable>(
  rows: readonly T[],
  cardHasCert: boolean,
): { front: T | null; back: T | null } {
  return { front: pickSide(rows, "front", cardHasCert), back: pickSide(rows, "back", cardHasCert) };
}

/** Front image per card id, for the inventory list thumbs. */
export function primaryFronts<T extends Pickable & { card_id: number }>(
  rows: readonly T[],
  cards: readonly { id: number; cert_number?: string | null }[],
): Map<number, T> {
  const byCard = new Map<number, T[]>();
  for (const r of rows) byCard.set(r.card_id, [...(byCard.get(r.card_id) ?? []), r]);
  const out = new Map<number, T>();
  for (const c of cards) {
    const pick = pickSide(byCard.get(c.id) ?? [], "front", hasCert(c));
    if (pick) out.set(c.id, pick);
  }
  return out;
}

// Which photo a sealed group shows (schema/034). Pure, client-safe.
//
// Per product_key: the owner upload, always; else the stock image unless the
// lot hides stock; else none. The view sealed_display_images applies the
// same rule minus the per-lot hide flag; keep the two in step.

import type { SealedImageRow, SealedImageSource } from "./constants";

export type ResolvedSealedImage = {
  source: SealedImageSource;
  id: number;
  storage_path: string;
  thumb_path: string;
};

/** `rows` are the sealed_images rows of ONE product_key (any order). */
export function resolveSealedImage(
  rows: readonly Pick<SealedImageRow, "id" | "source" | "storage_path" | "thumb_path">[],
  opts: { hideStock: boolean },
): ResolvedSealedImage | null {
  const pick = (s: SealedImageSource) => rows.find((r) => r.source === s);
  const win = pick("upload") ?? (opts.hideStock ? undefined : pick("stock"));
  return win ? { source: win.source, id: win.id, storage_path: win.storage_path, thumb_path: win.thumb_path } : null;
}

/** A lot hides its stock photo iff EVERY unit in it has the flag. Empty = not hidden. */
export function groupHidden(units: readonly { hide_stock_image: boolean }[]): boolean {
  return units.length > 0 && units.every((u) => u.hide_stock_image === true);
}

/** Same key the Sealed tab uses for a group (buildSealedGroups): lot_id, else unit-{id}. */
export function sealedGroupKey(u: { lot_id: string | null; id: number }): string {
  return u.lot_id ?? `unit-${u.id}`;
}

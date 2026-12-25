import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { primaryFronts } from "@/lib/card-images/precedence";
import { signPaths } from "@/lib/card-images/signed";
import {
  GALLERY_CARD_COLUMNS,
  GALLERY_SIGNED_URL_TTL,
  sortFeatured,
  toGalleryCard,
  type GalleryCard,
  type GallerySourceCard,
} from "@/lib/gallery";
import SlabGallery from "@/components/SlabGallery";
import "./gallery.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Gallery · Shotime Ledger" };

type FrontRow = {
  card_id: number;
  side: "front" | "back";
  source: "upload" | "psa";
  storage_path: string;
  thumb_path: string | null;
  preview_path: string | null;
};

// Slab Gallery (Daisy's locked spec). One read on page load, no polling:
// on-hand cards (held / listed) and their card_images rows, the front picked
// by the same precedence as /inventory (upload, else PSA for a slab), then
// ONE batch of signed URLs, valid 24 hours (GALLERY_SIGNED_URL_TTL) so a
// display wall left up all day keeps its photos with no refresh timer.
//
// Privacy: GALLERY_CARD_COLUMNS has no cost basis, and toGalleryCard copies an
// allow-list, so acquisition_cost never reaches the client component.
export default async function GalleryPage() {
  const supabase = await createClient();
  const [{ data: rows, error }, { data: imageRows }] = await Promise.all([
    supabase
      .from("cards")
      .select(GALLERY_CARD_COLUMNS)
      .in("status", ["held", "listed"])
      .order("id", { ascending: false }),
    // Before schema/033 the table is absent; the error is ignored and the
    // gallery shows its empty state.
    supabase.from("card_images").select("card_id, side, source, storage_path, thumb_path, preview_path"),
  ]);

  const source = (rows ?? []) as unknown as (GallerySourceCard & { cert_number: string | null })[];
  const fronts = primaryFronts((imageRows ?? []) as FrontRow[], source);
  // Hero / pinned: the original (a 1080px-wide display upscales the 480px
  // preview visibly). Vault wall: 480px preview. Filmstrip: 224px thumb.
  const signed = await signPaths(
    supabase,
    [...fronts.values()].flatMap((r) => [r.storage_path, r.preview_path, r.thumb_path]),
    GALLERY_SIGNED_URL_TTL,
  );

  const cards: GalleryCard[] = [];
  for (const c of source) {
    const f = fronts.get(c.id);
    if (!f) continue;
    const card = toGalleryCard(c, {
      imageUrl: signed.get(f.storage_path),
      previewUrl: f.preview_path ? signed.get(f.preview_path) : null,
      thumbUrl: f.thumb_path ? signed.get(f.thumb_path) : null,
    });
    if (card) cards.push(card);
  }

  return <SlabGallery cards={sortFeatured(cards)} loadError={error ? error.message : null} />;
}

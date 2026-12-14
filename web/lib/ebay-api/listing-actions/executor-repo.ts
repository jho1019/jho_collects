import type { SupabaseClient } from "@supabase/supabase-js";
import { listingImageBytes, type ListingImage } from "../../card-images/listing";
import { CARD_LISTING_COLUMNS, PRIMARY_IMAGE_COLUMNS, type CardForListing, type PlannedPhoto, type PrimaryImageRow } from "../card-listing/builder";
import type { OfferPayload } from "../cdp/payloads";
import { ApiError } from "../errors";
import type { EbayRest } from "../http";
import { createImageFromFile, type MediaClientOptions } from "../media";
import { assertSku, getOffersBySku, publishOffer } from "../offers";
import type { ActionRow, CreateCalls, ExecutorRepo, PublishCalls } from "./create-executor";

// Supabase + eBay wiring for create-executor.ts. Needs the SERVICE-ROLE
// client: listing_action_claim / _finish are granted to service_role only, and
// ebay_listings / listing_events / ebay_listing_images have no API-role grants.
// No "server-only" import, so scripts/ebay-listing-execute.ts can load it.

function dbError(op: string, err: { message?: string } | null): ApiError {
  console.error(`[ebay-api] executor ${op} failed:`, err?.message);
  return new ApiError(500, "database_error", `database error during ${op}`);
}

const ACTION_COLS = "id, user_id, environment, action, card_id, sku, params, reason, status, approved_by, approval_ref, result";

export function supabaseExecutorRepo(db: SupabaseClient): ExecutorRepo {
  return {
    async action(id) {
      const { data, error } = await db.from("listing_actions").select(ACTION_COLS).eq("id", id).maybeSingle();
      if (error) throw dbError("read listing action", error);
      return (data as ActionRow | null) ?? null;
    },
    async card(owner, cardId) {
      const { data, error } = await db.from("cards").select(CARD_LISTING_COLUMNS).eq("user_id", owner).eq("id", cardId).maybeSingle();
      if (error) throw dbError("read card", error);
      return (data as unknown as CardForListing | null) ?? null;
    },
    async primaryImages(owner, cardId) {
      const { data, error } = await db.from("card_primary_images").select(PRIMARY_IMAGE_COLUMNS).eq("user_id", owner).eq("card_id", cardId);
      if (error) throw dbError("read card_primary_images (is schema/033 applied?)", error);
      return (data ?? []) as unknown as PrimaryImageRow[];
    },
    async config(environment) {
      const { data, error } = await db.from("ebay_config").select("key, value").eq("environment", environment);
      if (error) throw dbError("read ebay_config", error);
      return Object.fromEntries(((data ?? []) as { key: string; value: string }[]).map((r) => [r.key, r.value]));
    },
    async cardIdForSku(owner, sku) {
      const { data, error } = await db.from("cards").select("id").eq("user_id", owner).eq("sku", sku).limit(1);
      if (error) throw dbError("read card by sku", error);
      return (data?.[0] as { id: number } | undefined)?.id ?? null;
    },
    async claim(id) {
      const { data, error } = await db.rpc("listing_action_claim", { p_action_id: id });
      if (error) throw dbError("claim listing action", error);
      return ((data ?? []) as ActionRow[])[0] ?? null;
    },
    async finish(id, status, httpStatus, result, err) {
      const { data, error } = await db.rpc("listing_action_finish", {
        p_action_id: id, p_status: status, p_http_status: httpStatus, p_result: result, p_error: err,
      });
      if (error) throw dbError("finish listing action", error);
      if (!((data ?? []) as unknown[]).length) throw new ApiError(409, "not_executing", `listing action ${id} was not executing`);
    },
    async uploadedImages(environment, cardId) {
      const { data, error } = await db.from("ebay_listing_images").select("side, sha256, image_url, expires_at")
        .eq("environment", environment).eq("card_id", cardId);
      if (error) throw dbError("read ebay_listing_images (is schema/035 applied?)", error);
      return (data ?? []) as { side: "front" | "back"; sha256: string; image_url: string; expires_at: string | null }[];
    },
    async saveUploadedImage(environment, cardId, actionId, img) {
      const { error } = await db.from("ebay_listing_images").upsert(
        { environment, card_id: cardId, action_id: actionId, ...img },
        { onConflict: "environment,card_id,side,sha256" });
      if (error) throw dbError("record uploaded image", error);
    },
    async setCardSkuIfNull(owner, cardId, sku) {
      const { error } = await db.from("cards").update({ sku }).eq("id", cardId).eq("user_id", owner).is("sku", null);
      if (error) throw dbError("set cards.sku", error);
    },
    async linkListing(environment, l) {
      const { error } = await db.from("ebay_listings").upsert({
        environment, sku: l.sku, offer_id: l.offer_id, listing_id: l.listing_id, card_id: l.card_id, title: l.title,
        price: l.price, currency: "USD", status: l.status, source: "inventory", updated_at: new Date().toISOString(),
      }, { onConflict: "environment,sku" });
      if (error) throw dbError("upsert ebay_listings", error);
    },
    async logEvent(e) {
      const { error } = await db.from("listing_events").insert(e);
      if (error) throw dbError("log listing event", error);
    },
    async succeededCreate(environment, cardId) {
      const { data, error } = await db.from("listing_actions").select(ACTION_COLS)
        .eq("environment", environment).eq("card_id", cardId).eq("action", "create").eq("status", "succeeded")
        .order("id", { ascending: false }).limit(1);
      if (error) throw dbError("read succeeded create", error);
      return ((data ?? []) as ActionRow[])[0] ?? null;
    },
    async markCardListed(owner, cardId, price, on) {
      const { error } = await db.from("cards").update({ status: "listed", list_channel: "ebay", list_price: price, listed_on: on })
        .eq("id", cardId).eq("user_id", owner).in("status", ["held", "listed"]);
      if (error) throw dbError("mark card listed", error);
    },
  };
}

/** card-images bucket bytes for a planned photo (listing.ts listingImageBytes). */
export function bucketImageBytes(db: SupabaseClient) {
  return (p: PlannedPhoto) => listingImageBytes(db, { side: p.side, path: p.path } as ListingImage);
}

/** The real eBay calls. Inventory via EbayRest (user token), photos via the Media API. */
export function ebayListingCalls(rest: EbayRest, media: MediaClientOptions): CreateCalls & PublishCalls {
  return {
    uploadImage: (img) => createImageFromFile(media, img),
    async putInventoryItem(sku, body) {
      await rest.call("PUT", `/sell/inventory/v1/inventory_item/${encodeURIComponent(assertSku(sku))}`, {
        body, context: "create or replace inventory item",
      });
    },
    getOffersBySku: (sku) => getOffersBySku(rest, sku),
    async createOffer(offer: OfferPayload) {
      const r = await rest.call<{ offerId?: string }>("POST", "/sell/inventory/v1/offer", { body: offer, context: "create offer" });
      if (!r?.offerId) throw new ApiError(502, "ebay_bad_response", "create offer: eBay returned no offerId");
      return r.offerId;
    },
    publishOffer: (offerId) => publishOffer(rest, offerId),
  };
}

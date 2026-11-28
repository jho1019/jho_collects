import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { getEbayConfig, SCOPE_BASE, type Env } from "./config";
import { fetchOrders } from "./fulfillment";
import { EbayRest, type FetchLike } from "./http";
import { filterStatus, fromTrading, inventoryListings, mergeListings } from "./listings";
import type { ListingSyncDeps } from "./listing-sync/run";
import { supabaseListingSyncRepo } from "./listing-sync/supabase-repo";
import { getAppToken } from "./oauth";
import { supabaseTokenStore } from "./store";
import { supabaseSyncRepo } from "./sync/supabase-repo";
import type { SyncDeps } from "./sync/run";
import { getUserAccessToken } from "./tokens";
import { getActiveListingsPaged } from "./trading";

// Per-request wiring for route handlers. Reads env at call time (never at
// import), so `next build` needs no eBay or service-role secrets.

const nodeFetch: FetchLike = (input, init) => fetch(input, { ...init, cache: "no-store" });

export function ebayContext(env: Env = process.env) {
  const config = getEbayConfig(env);
  const db = createAdminClient();
  const tokenStore = supabaseTokenStore(db);
  const userToken = () => getUserAccessToken({ store: tokenStore, config, fetch: nodeFetch });
  const rest = (token: () => Promise<string>) =>
    new EbayRest({ apiBase: config.endpoints.api, fetch: nodeFetch, token, marketplaceId: config.marketplaceId });
  return {
    env,
    config,
    db,
    fetch: nodeFetch,
    tokenStore,
    userToken,
    /** Sell APIs + Trading: the seller's OAuth user token. */
    userRest: rest(userToken),
    /** Browse: client-credentials app token, base scope. */
    appRest: rest(() => getAppToken(config, nodeFetch, [SCOPE_BASE])),
  };
}

export type EbayContext = ReturnType<typeof ebayContext>;

export function syncDeps(ctx: EbayContext): SyncDeps {
  return {
    environment: ctx.config.environment,
    repo: supabaseSyncRepo(ctx.db, ctx.env),
    fetchOrders: (since) => fetchOrders(ctx.userRest, { field: "lastmodifieddate", since }),
  };
}

/** Pages of 200 the listing sync reads from GetMyeBaySelling (5,000 listings). */
export const LISTING_SYNC_MAX_TRADING_PAGES = 25;

/**
 * Read-only listing sync wiring. The eBay calls here are READS: Inventory
 * API GETs (inventory_item, offer?sku=) and Trading GetMyeBaySelling.
 */
export function listingSyncDeps(ctx: EbayContext): ListingSyncDeps {
  const env = ctx.config.environment;
  return {
    environment: env,
    repo: supabaseListingSyncRepo(ctx.db, ctx.env),
    async fetchListings() {
      const [inv, trading] = await Promise.all([
        inventoryListings(ctx.userRest, env),
        getActiveListingsPaged({
          endpoint: ctx.config.endpoints.trading, fetch: ctx.fetch, token: ctx.userToken,
          maxPages: LISTING_SYNC_MAX_TRADING_PAGES,
        }),
      ]);
      const listings = filterStatus(mergeListings(inv, fromTrading(trading.items, env)), "active");
      return { listings, complete: trading.complete, fetched: { inventory: inv.length, trading: trading.items.length } };
    },
  };
}

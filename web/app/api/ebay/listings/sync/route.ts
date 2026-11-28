import type { NextRequest } from "next/server";
import { ebayContext, listingSyncDeps } from "@/lib/ebay-api/context";
import { runListingSync } from "@/lib/ebay-api/listing-sync/run";
import { apiRoute, boolParam, intParam } from "@/lib/ebay-api/respond";

// POST /api/ebay/listings/sync?dry_run=true&sample=5
// Read-only mirror of eBay's ACTIVE listings into ebay_listings. eBay calls
// are reads only (Inventory GETs + Trading GetMyeBaySelling).
//   dry_run defaults to TRUE: plan + counts + a small sample, NO writes.
//   dry_run=false writes ebay_listings only (never eBay, cards, transactions).
export const maxDuration = 60;

export const POST = apiRoute(async (req: NextRequest) => {
  const sp = req.nextUrl.searchParams;
  const dryRun = boolParam(sp, "dry_run", true);
  const sampleSize = intParam(sp, "sample", 5, 0, 20);
  return runListingSync(listingSyncDeps(ebayContext()), { dryRun, sampleSize });
});

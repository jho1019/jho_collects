import type { NextRequest } from "next/server";
import { getEbayEnvironment } from "@/lib/ebay-api/config";
import { ApiError } from "@/lib/ebay-api/errors";
import { readSyncedListings, type SyncedQuery } from "@/lib/ebay-api/listing-sync/supabase-repo";
import { apiRoute, intParam } from "@/lib/ebay-api/respond";
import { createAdminClient } from "@/lib/supabase/admin";

// GET /api/ebay/listings/synced?status=published|ended|unpublished|all&limit=100&offset=0
// The mirrored ebay_listings (no eBay call), each with its linked card
// (id, title, category, status) and the OPEN listing action, if any.
const STATUSES = ["published", "ended", "unpublished", "all"] as const;

export const GET = apiRoute(async (req: NextRequest) => {
  const sp = req.nextUrl.searchParams;
  const status = (sp.get("status") || "published") as SyncedQuery["status"];
  if (!STATUSES.includes(status)) throw new ApiError(400, "invalid_param", `status must be one of ${STATUSES.join(", ")}`);
  const limit = intParam(sp, "limit", 100, 1, 500);
  const offset = intParam(sp, "offset", 0, 0, 100_000);
  return readSyncedListings(createAdminClient(), getEbayEnvironment(), { status, limit, offset });
});

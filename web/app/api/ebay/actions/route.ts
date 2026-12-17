import type { NextRequest } from "next/server";
import { getEbayEnvironment } from "@/lib/ebay-api/config";
import { ApiError } from "@/lib/ebay-api/errors";
import { parseBatchId, proposeActions, proposerFrom } from "@/lib/ebay-api/listing-actions/propose";
import {
  ACTION_KINDS, ACTION_STATUSES, listActions, listBatches, supabaseActionsRepo, type ActionsQuery,
} from "@/lib/ebay-api/listing-actions/supabase-repo";
import { apiRoute, intParam, readJson } from "@/lib/ebay-api/respond";
import { createAdminClient } from "@/lib/supabase/admin";

// POST /api/ebay/actions   propose listing actions (end / reprice / create / publish). Body:
//   {"batch_id"?: uuid, "actions": [{"action": "end", "listing_id": "236...", "reason": "...", "params"?: {...}}]}
//   create:  {"action": "create", "card_id": 113, "reason": "...", "params": {"price": "12.50"}}
//            card_id only (no listing_id / offer_id / sku); price is required and is
//            the ONLY price the executor will list at. The result carries the exact
//            payloads in preview.create and a chat-ready `preview_text`. cards.sku is
//            NOT written here (a generated card-<id> is persisted only on execution).
//            One open create per card. pc cards are blocked.
//   publish: {"action": "publish", "card_id": 113, "reason": "..."} — publishes the
//            unpublished offer of that card's succeeded create. A separate row, so it
//            needs its own approval (approved_by johnny + its own approval_ref).
//   Up to 200 per call. Always inserted as status 'proposed'. Per-item result:
//   created | duplicate | blocked_by_pc | invalid. Never calls eBay.
// GET  /api/ebay/actions?status=&action=&batch_id=&limit=&offset=     the queue and outcomes
// GET  /api/ebay/actions?view=batches[&batch_id=]                     per-batch rollup
//
// There is deliberately NO approve and NO execute route. Approval is recorded
// from Bowser Jr.'s chat with a connector UPDATE (docs/ebay-listings-tool.md):
// status approved + approved_by 'johnny' + approval_ref, unchanged. Execution is
// server-side only: create / publish via scripts/ebay-listing-execute.ts
// (dry run by default; lib/ebay-api/listing-actions/create-executor.ts).

export const POST = apiRoute(async (req: NextRequest) => {
  const body = await readJson(req);
  const db = createAdminClient();
  return proposeActions(
    {
      environment: getEbayEnvironment(), repo: supabaseActionsRepo(db), proposer: proposerFrom(req.headers),
      env: process.env, marketplaceId: process.env.EBAY_MARKETPLACE_ID?.trim() || "EBAY_US",
    },
    body,
  );
});

export const GET = apiRoute(async (req: NextRequest) => {
  const sp = req.nextUrl.searchParams;
  const db = createAdminClient();
  const environment = getEbayEnvironment();
  const batchId = parseBatchId(sp.get("batch_id"));
  const view = sp.get("view") || "actions";
  if (view === "batches") return listBatches(db, environment, { batchId, limit: intParam(sp, "limit", 50, 1, 200) });
  if (view !== "actions") throw new ApiError(400, "invalid_param", "view must be actions or batches");

  const status = sp.get("status") || null;
  if (status && !(ACTION_STATUSES as readonly string[]).includes(status)) {
    throw new ApiError(400, "invalid_param", `status must be one of ${ACTION_STATUSES.join(", ")}`);
  }
  const action = sp.get("action") || null;
  if (action && !(ACTION_KINDS as readonly string[]).includes(action)) {
    throw new ApiError(400, "invalid_param", `action must be one of ${ACTION_KINDS.join(", ")}`);
  }
  return listActions(db, environment, {
    status: status as ActionsQuery["status"], action: action as ActionsQuery["action"], batchId,
    limit: intParam(sp, "limit", 100, 1, 500), offset: intParam(sp, "offset", 0, 0, 100_000),
  });
});

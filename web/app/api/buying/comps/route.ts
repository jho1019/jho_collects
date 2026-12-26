import type { NextRequest } from "next/server";
import { handleGet, handlePost, parseCompPost, parseCompQuery } from "@/lib/buying/comps-api";
import { apiRoute, json, readJson } from "@/lib/ebay-api/respond";
import { createAdminClient } from "@/lib/supabase/admin";

// GET  /api/buying/comps?buying_list_id=<id> | ?notion_page_id=<id>
//        -> { target, comps } (comps newest first)
// POST /api/buying/comps  { buying_list_id | notion_page_id, comp_price,
//        observed_on?, source? ("pricecharting"), max_buy_price?, source_url?, notes? }
//        -> 201 { action: "inserted", comp, target_id } | 200 { action: "updated", ... }
//
// Machine-facing (x-api-key via apiRoute; excluded from the login redirect in
// proxy.ts). Service-role client, so it reads the buying_list / comps tables
// directly — never buying_targets, which filters on auth.uid(). Logic and
// validation live in lib/buying/comps-api.ts.

export const GET = apiRoute(async (req: NextRequest) => {
  const ref = parseCompQuery(req.nextUrl.searchParams);
  return handleGet(createAdminClient(), ref);
});

export const POST = apiRoute(async (req: NextRequest) => {
  const input = parseCompPost(await readJson(req));
  const out = await handlePost(createAdminClient(), input);
  return json(out.body, out.status);
});

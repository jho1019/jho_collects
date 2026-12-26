// Seed the 17 Notion Buy List Ohtani PC targets into buying_list + comps.
//
//   npx tsx scripts/seed-buying-ohtani.ts                      # dry run (SELECTs only)
//   npx tsx scripts/seed-buying-ohtani.ts --execute [--allow-remote] [--user-id <uuid>]
//
// All decisions live in lib/buying/seed-ohtani.ts (pure, unit-tested); this
// file only reads, prints the plan, and on --execute writes it. Dry run by
// default. A non-local Supabase host needs --allow-remote as well as
// --execute. Needs schema/036_buying_comp_history.sql: without it the dry run
// still plans (by attributes) and says so, and --execute refuses.
//
// Reads web/.env.local if present (never prints values). Needs
// NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY.
// Updates touch only notion_page_id and max_price, always by id. Comps are
// inserted or updated by id — never upserted on the partial unique index.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import {
  OHTANI_PC_TARGETS,
  buildSeedPlan,
  executeRefusal,
  isLocalHost,
  buyingUpdatePayload,
  compUpdatePayload,
  formatPlan,
  type ExistingBuyingRow,
  type ExistingComp,
} from "../lib/buying/seed-ohtani";
import { isMissingColumnError } from "../lib/buying/comp-history";

const USAGE = `usage: npx tsx scripts/seed-buying-ohtani.ts [options]

  (no flags)       dry run: read buying_list / comps and print the plan
  --execute        apply the plan
  --allow-remote   with --execute, permit a Supabase host that is not localhost / 127.0.0.1
  --user-id <uuid> owner for inserted rows (default: the single user_id on buying_list)`;

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

const { values } = parseArgs({
  options: {
    execute: { type: "boolean", default: false },
    "allow-remote": { type: "boolean", default: false },
    "user-id": { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
if (values.help) { console.log(USAGE); process.exit(0); }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (values["user-id"] !== undefined && !UUID_RE.test(values["user-id"])) die(`--user-id must be a uuid\n\n${USAGE}`, 2);

const envFile = join(__dirname, "..", ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!rawUrl || !key) die("Set NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY.");
const url = rawUrl.trim().replace(/\/+$/, "").replace(/\/rest\/v1$/, "").replace(/\/+$/, "");
let host: string;
try { host = new URL(url).hostname; } catch { die("Supabase URL is not a valid URL."); }
const isLocal = isLocalHost(host);
{
  const refusal = executeRefusal({ execute: values.execute, allowRemote: values["allow-remote"], host });
  if (refusal) die(refusal);
}

const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });

const BUYING_COLS =
  "id, user_id, title, player, year, set_name, card_number, parallel, grader, grade_min, status, purpose, max_price, image_path";

type PgErr = { code?: string; message?: string } | null;

// Same rule as the app's fallback (42703 / PGRST204 / "does not exist" naming
// a 036 column). A CHECK violation that merely names the column is a real error.
const missingColumn = (err: PgErr) => isMissingColumnError(err);

async function main() {
  console.log(`Supabase host: ${host}${isLocal ? " (local)" : ""}`);
  console.log(values.execute ? "Mode: EXECUTE" : "Mode: dry run (no writes)");

  // ---- buying_list
  let migrated = true;
  let existing: ExistingBuyingRow[];
  {
    const r = await db.from("buying_list").select(`${BUYING_COLS}, notion_page_id`).order("id");
    if (r.error && missingColumn(r.error)) {
      migrated = false;
      const r2 = await db.from("buying_list").select(BUYING_COLS).order("id");
      if (r2.error) die(`buying_list read failed: ${r2.error.message}`);
      existing = (r2.data ?? []) as ExistingBuyingRow[];
    } else if (r.error) {
      die(`buying_list read failed: ${r.error.message}`);
    } else {
      existing = (r.data ?? []) as unknown as ExistingBuyingRow[];
    }
  }
  if (!migrated) console.log("NOTE: migration 036 not applied (buying_list.notion_page_id missing). Planning by attributes only.");

  // ---- owner
  let userId = values["user-id"];
  if (!userId) {
    const ids = [...new Set(existing.map((r) => r.user_id).filter((u): u is string => !!u))];
    if (ids.length !== 1) die(`Cannot derive user_id: buying_list has ${ids.length} distinct user_id values. Pass --user-id.`);
    userId = ids[0];
  }

  // ---- comps for the existing rows (the only ones that can already have a baseline)
  let comps: ExistingComp[] = [];
  const ids = existing.map((r) => r.id);
  if (ids.length > 0) {
    const base = "id, buying_list_id, source, observed_on, price, notes";
    const r = migrated
      ? await db.from("comps").select(`${base}, max_buy_price, source_url`).in("buying_list_id", ids)
      : await db.from("comps").select(base).in("buying_list_id", ids);
    if (r.error && migrated && missingColumn(r.error)) {
      die("comps.max_buy_price / source_url missing although buying_list.notion_page_id exists: 036 partly applied? Stopping.");
    }
    if (r.error) die(`comps read failed: ${r.error.message}`);
    comps = (r.data ?? []) as unknown as ExistingComp[];
  }

  const plan = buildSeedPlan(existing, comps, { userId, targets: OHTANI_PC_TARGETS });
  console.log("");
  console.log(formatPlan(plan));

  if (!values.execute) {
    console.log("\nDry run: nothing written. Re-run with --execute to apply.");
    return;
  }
  {
    const refusal = executeRefusal({ execute: values.execute, allowRemote: values["allow-remote"], host, migrated });
    if (refusal) die(refusal);
  }

  // ---- execute
  for (const u of plan.updates) {
    if (u.unchanged) continue;
    const { error } = await db.from("buying_list").update(buyingUpdatePayload(u)).eq("id", u.id);
    if (error) die(`update buying_list id ${u.id} failed: ${error.message}`);
    console.log(`updated buying_list id ${u.id}`);
  }

  const newIds = new Map<string, number>();
  for (const row of plan.inserts) {
    const { data, error } = await db.from("buying_list").insert(row).select("id").single();
    if (error || !data) die(`insert '${row.title}' failed: ${error?.message ?? "no id returned"}`);
    newIds.set(row.notion_page_id, (data as { id: number }).id);
    console.log(`inserted buying_list id ${(data as { id: number }).id}: ${row.title}`);
  }

  for (const c of plan.comps) {
    if (c.action === "unchanged") continue;
    if (c.action === "update") {
      const { error } = await db.from("comps").update(compUpdatePayload(c.row)).eq("id", c.existing_comp_id!);
      if (error) die(`update comp ${c.existing_comp_id} failed: ${error.message}`);
      console.log(`updated comp ${c.existing_comp_id} (${c.title})`);
      continue;
    }
    const buyingListId = c.buying_list_id ?? newIds.get(c.notion_page_id);
    if (buyingListId == null) die(`no buying_list id for comp of '${c.title}'`);
    const { data, error } = await db.from("comps").insert({ ...c.row, buying_list_id: buyingListId }).select("id").single();
    if (error || !data) die(`insert comp for '${c.title}' failed: ${error?.message ?? "no id returned"}`);
    console.log(`inserted comp ${(data as { id: number }).id} for buying_list id ${buyingListId}`);
  }
  console.log("\nDone. Re-run without flags: the plan should show 0 inserts and only unchanged.");
}

void main();

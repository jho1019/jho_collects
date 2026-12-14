// Execute ONE approved eBay listing action (create or publish).   docs/ebay-listings-tool.md
//
//   npx tsx scripts/ebay-listing-execute.ts --action-id 7                 # dry run (default)
//   npx tsx scripts/ebay-listing-execute.ts --action-id 7 --out p.json    # dry run, payloads to a file
//   npm run ebay:execute -- --action-id 7 --execute                       # REAL: sends to eBay
//
// Dry run (the default) reads the database only: no eBay call, no write. It
// works on a merely proposed row and labels its approval status. A real run
// (--execute) requires the row approved (status approved, approved_by
// 'johnny', approval_ref). create stops at an UNPUBLISHED offer; publish is a
// separate action with its own approval. One action per run, on purpose.
//
// Reads web/.env.local if present (never prints values). Needs
// NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY;
// a real run also needs EBAY_CLIENT_ID / EBAY_CLIENT_SECRET / EBAY_RUNAME and a
// stored OAuth token. Refuses a non-local Supabase URL unless --allow-remote.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import type { EbayEnvironment } from "../lib/ebay-api/config";
import { executeCreate, executePublish, type ExecutorDeps } from "../lib/ebay-api/listing-actions/create-executor";
import { bucketImageBytes, supabaseExecutorRepo } from "../lib/ebay-api/listing-actions/executor-repo";

const USAGE = `usage: npx tsx scripts/ebay-listing-execute.ts --action-id <id> [options]

  --execute        REAL run: send to eBay (default is a dry run: no eBay call, no write)
  --resume         with --execute: continue a row left 'executing' by a run that died
  --out <file>     also write the JSON report (payloads included) to <file>
  --allow-remote   permit a Supabase URL that is not localhost / 127.0.0.1`;

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

const { values } = parseArgs({
  options: {
    "action-id": { type: "string" },
    execute: { type: "boolean", default: false },
    resume: { type: "boolean", default: false },
    out: { type: "string" },
    "allow-remote": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
if (values.help) { console.log(USAGE); process.exit(0); }

const actionId = Number(values["action-id"]);
if (!Number.isSafeInteger(actionId) || actionId <= 0) die(`--action-id must be a positive integer\n\n${USAGE}`, 2);
if (values.resume && !values.execute) die("--resume only applies with --execute", 2);

const envFile = join(__dirname, "..", ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) die("Set NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY.");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1"].includes(host) && !values["allow-remote"]) {
  die(`Refusing: Supabase host ${host} is not local. Verify against a local database, or pass --allow-remote once Johnny has said go.`);
}
const environmentRaw = (process.env.EBAY_ENV ?? "production").trim().toLowerCase();
if (environmentRaw !== "production" && environmentRaw !== "sandbox") die(`EBAY_ENV must be production or sandbox, got ${environmentRaw}`);
const environment = environmentRaw as EbayEnvironment;

const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });

async function realEbay(): Promise<Pick<ExecutorDeps, "ebay" | "imageBytes">> {
  // Loaded only for --execute: these modules are server-only (run through
  // `npm run ebay:execute`, which sets the react-server condition).
  const [{ getEbayConfig }, { EbayRest }, { supabaseTokenStore }, { getUserAccessToken }, { MEDIA_BASE }, { ebayListingCalls }] = await Promise.all([
    import("../lib/ebay-api/config"), import("../lib/ebay-api/http"), import("../lib/ebay-api/store"),
    import("../lib/ebay-api/tokens"), import("../lib/ebay-api/media"), import("../lib/ebay-api/listing-actions/executor-repo"),
  ]);
  const config = getEbayConfig(process.env);
  const fetchFn = (input: string, init?: RequestInit) => fetch(input, init);
  const token = () => getUserAccessToken({ store: supabaseTokenStore(db), config, fetch: fetchFn });
  const rest = new EbayRest({ apiBase: config.endpoints.api, fetch: fetchFn, token, marketplaceId: config.marketplaceId });
  return { ebay: ebayListingCalls(rest, { base: MEDIA_BASE[config.environment], fetch: fetchFn, token }), imageBytes: bucketImageBytes(db) };
}

async function main() {
  const repo = supabaseExecutorRepo(db);
  const row = await repo.action(actionId);
  if (!row) die(`listing action ${actionId} not found`);
  if (row.action !== "create" && row.action !== "publish") die(`listing action ${actionId} is ${row.action}; this executor runs create and publish only`);

  const deps: ExecutorDeps = {
    environment,
    marketplaceId: process.env.EBAY_MARKETPLACE_ID?.trim() || "EBAY_US",
    env: process.env,
    repo,
    actor: "executor-cli",
    ...(values.execute ? await realEbay() : {}),
  };
  const opts = { execute: values.execute, resume: values.resume };
  const report = row.action === "create" ? await executeCreate(deps, actionId, opts) : await executePublish(deps, actionId, opts);
  const json = JSON.stringify(report, null, 2);
  if (values.out) writeFileSync(values.out, `${json}\n`);
  console.log(json);
  if (report.outcome === "refused" || report.outcome === "failed") process.exit(1);
}

main().catch((e) => die(e instanceof Error ? e.message : String(e)));

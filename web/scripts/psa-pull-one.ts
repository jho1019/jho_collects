// PSA cert scan pull — ONE card, one GetImagesByCertNumber call.   docs/card-images.md
//
//   npx tsx scripts/psa-pull-one.ts --card-id 104 [--front-only] [--replace-psa] [--dry-run]
//
// Reads web/.env.local if present (never prints values). Needs
// PSA_API_TOKEN, NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and
// SUPABASE_SERVICE_ROLE_KEY. Refuses a non-local Supabase URL unless
// --allow-remote is given: local verification runs against a local DB,
// never prod. There is no multi-card mode on purpose (no bulk pull).

import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { PsaError, psaToken, pullPsaImagesForCard } from "../lib/card-images/psa";

const USAGE = `usage: npx tsx scripts/psa-pull-one.ts --card-id <id> [options]

  --front-only     persist only the front scan (one-image verification run)
  --replace-psa    replace an existing PSA row for the side (never an upload)
  --dry-run        read the card and report what would happen; no PSA call, no writes
  --allow-remote   permit a Supabase URL that is not localhost / 127.0.0.1`;

function die(msg: string, code = 1): never {
  console.error(msg);
  process.exit(code);
}

const { values } = parseArgs({
  options: {
    "card-id": { type: "string" },
    "front-only": { type: "boolean", default: false },
    "replace-psa": { type: "boolean", default: false },
    "dry-run": { type: "boolean", default: false },
    "allow-remote": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
if (values.help) { console.log(USAGE); process.exit(0); }

const cardId = Number(values["card-id"]);
if (!Number.isSafeInteger(cardId) || cardId <= 0) die(`--card-id must be a positive integer\n\n${USAGE}`, 2);

const envFile = join(__dirname, "..", ".env.local");
if (existsSync(envFile)) process.loadEnvFile(envFile);

// Token before anything touches the network (Supabase included).
let token: string;
try { token = psaToken(process.env); } catch (e) { die(e instanceof Error ? e.message : String(e)); }

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) die("Set NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL) and SUPABASE_SERVICE_ROLE_KEY.");
const host = new URL(url).hostname;
if (!["localhost", "127.0.0.1", "::1"].includes(host) && !values["allow-remote"]) {
  die(`Refusing: Supabase host ${host} is not local. Verify against a local database, or pass --allow-remote once Johnny has said go.`);
}

const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });

async function main() {
  try {
    const report = await pullPsaImagesForCard(db, {
      cardId,
      token,
      sides: values["front-only"] ? ["front"] : ["front", "back"],
      replacePsa: values["replace-psa"],
      dryRun: values["dry-run"],
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (e) {
    if (e instanceof PsaError) die(`PSA pull failed (${e.code}): ${e.message}`);
    throw e;
  }
}

void main();

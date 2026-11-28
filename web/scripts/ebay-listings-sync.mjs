#!/usr/bin/env node
// Read-only eBay listing sync, from the command line, against the DEPLOYED
// route (POST /api/ebay/listings/sync). Plain Node, no build step.
//
//   BASE_URL=https://jho-collects.vercel.app SHOTIME_API_KEY=... npm run ebay:listings-sync
//   ... npm run ebay:listings-sync -- --apply      # write the mirror (ebay_listings only)
//
// Holds no eBay or Supabase credential: only the x-api-key for the route,
// read from the environment and never printed. Prints COUNTS ONLY: no
// titles, no listing ids, no SKUs, no secrets. Default is a dry run.
//
// Exit codes: 0 ok, 1 request failed (HTTP error / network / bad JSON),
// 2 usage or missing environment.

import { pathToFileURL } from "node:url";

const USAGE = `usage: ebay-listings-sync [--apply] [--help]
  default   dry run: eBay is read, nothing is written anywhere
  --apply   write the mirror (ebay_listings only; eBay is still only read)
env: BASE_URL (e.g. https://jho-collects.vercel.app), SHOTIME_API_KEY`;

/** @param {string[]} argv */
export function parseArgs(argv) {
  let apply = false;
  for (const a of argv) {
    if (a === "--apply") apply = true;
    else if (a === "--dry-run") apply = false;
    else if (a === "--help" || a === "-h") return { help: true, apply: false };
    else return { error: `unknown argument: ${a}` };
  }
  return { help: false, apply };
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 * @param {{ fetch: (url: string, init: RequestInit) => Promise<Response>, log: (s: string) => void, err: (s: string) => void }} io
 * @returns {Promise<number>} exit code
 */
export async function main(argv, env, io) {
  const args = parseArgs(argv);
  if ("error" in args) { io.err(args.error); io.err(USAGE); return 2; }
  if (args.help) { io.log(USAGE); return 0; }

  const base = (env.BASE_URL ?? "").trim().replace(/\/+$/, "");
  const key = (env.SHOTIME_API_KEY ?? "").trim();
  const missing = [!base && "BASE_URL", !key && "SHOTIME_API_KEY"].filter(Boolean);
  if (missing.length) { io.err(`missing environment: ${missing.join(", ")}`); return 2; }
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) {
    io.err("BASE_URL must be https:// (or http://localhost)");
    return 2;
  }

  const url = `${base}/api/ebay/listings/sync?dry_run=${args.apply ? "false" : "true"}&sample=0`;
  let res;
  try {
    res = await io.fetch(url, { method: "POST", headers: { "x-api-key": key, "x-actor": "cli" } });
  } catch {
    io.err("request failed: could not reach BASE_URL");
    return 1;
  }
  let body;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const code = body && typeof body === "object" && body.error && typeof body.error.code === "string" ? body.error.code : "unknown";
    io.err(`request failed: HTTP ${res.status} (${code})`);
    return 1;
  }
  if (!body || typeof body !== "object" || !body.counts || typeof body.counts !== "object") {
    io.err("request failed: unexpected response");
    return 1;
  }

  io.log(`listing sync: ${body.dry_run ? "DRY RUN (nothing written)" : "APPLIED (ebay_listings written)"}`);
  io.log(`complete fetch: ${body.complete === true ? "yes" : "no"}`);
  if (typeof body.ended_refused === "string") io.log(`ended marking refused: ${body.ended_refused}`);
  for (const [k, v] of Object.entries(body.counts)) {
    if (typeof v === "number") io.log(`  ${k}: ${v}`);
  }
  if (body.durations_ms && typeof body.durations_ms === "object") {
    const d = Object.entries(body.durations_ms).filter(([, v]) => typeof v === "number").map(([k, v]) => `${k} ${v}ms`);
    if (d.length) io.log(`durations: ${d.join(", ")}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env, { fetch, log: (s) => console.log(s), err: (s) => console.error(s) })
    .then((code) => process.exit(code));
}

// Sealed write path + sealed sales in profit, end to end against the LOCAL
// Supabase stack only. Run from web/:
//
//   npx tsx --conditions=react-server scripts/sealed-edit-local-e2e.ts
//
// (--conditions=react-server lets lib/dashboard/load.ts's `import
// "server-only"` resolve, so the script reads exactly what the dashboard reads.)
//
// Refuses to run unless NEXT_PUBLIC_SUPABASE_URL is 127.0.0.1 / localhost.
// Signs in with the local login file (never printed) and uses the anon key +
// that session: RLS applies, as in the app. Every row it creates is a
// sealed_products row named 'E2E …' or the sale row the 028 functions write
// for one (description = that name), and it deletes exactly those at the end.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { loadScoreboardData } from "../lib/dashboard/load";
import { netProfit, profitEvents, saleProfits } from "../lib/dashboard/profit";
import { pacificToday } from "../lib/sealedEdit";
import {
  createSealedLot,
  deleteSealedLot,
  deleteSealedUnit,
  sellSealedLot,
  updateSealedLot,
  updateSealedUnit,
} from "../lib/sealedWrites";

const PREFIX = "E2E ";
const LOGIN_FILE = "/workspace/jho-collects-local/local-login.txt";
const DB_CONTAINER = "supabase_db_jho-collects-local";

function readEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

function readLogin(): { email: string; password: string } {
  const text = readFileSync(LOGIN_FILE, "utf8");
  const get = (k: string) => text.match(new RegExp(`^${k}:\\s*(.+)$`, "m"))?.[1].trim();
  const email = get("Email");
  const password = get("Password");
  if (!email || !password) throw new Error(`no Email / Password lines in ${LOGIN_FILE}`);
  return { email, password };
}

function psql(sql: string): string {
  return execFileSync("docker", ["exec", DB_CONTAINER, "psql", "-U", "postgres", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
  }).trim();
}

const fmt = (cents: number) => `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toFixed(2)}`;
const rows: [string, string][] = [];
function step(name: string, detail: string) {
  rows.push([name, detail]);
  console.log(`  ✓ ${name.padEnd(34)} ${detail}`);
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}
function must<T extends { ok: boolean }>(r: T, what: string): Extract<T, { ok: true }> {
  if (!r.ok) throw new Error(`${what} failed: ${JSON.stringify(r)}`);
  return r as Extract<T, { ok: true }>;
}

/** All-time net profit in cents, computed exactly as the dashboard does. */
async function allTimeProfit(client: SupabaseClient): Promise<number> {
  const data = await loadScoreboardData(client);
  return netProfit(profitEvents(data.txns, saleProfits(data.txns, data.cards, data.sealed)));
}

/** Deletes every E2E sealed row and the sale rows linked to / named for them. */
async function cleanup(client: SupabaseClient): Promise<{ units: number; txns: number }> {
  const { data: units, error } = await client
    .from("sealed_products")
    .select("id, sale_transaction_id")
    .like("product_name", `${PREFIX}%`);
  if (error) throw new Error(`cleanup read: ${error.message}`);
  const linked = (units ?? []).map((u) => u.sale_transaction_id).filter((x): x is number => x != null);
  if ((units ?? []).length) {
    const del = await client.from("sealed_products").delete().like("product_name", `${PREFIX}%`);
    if (del.error) throw new Error(`cleanup units: ${del.error.message}`);
  }
  // Sale rows: those the E2E units pointed at, plus orphans from an earlier
  // aborted run — only type sale, only description 'E2E …'.
  const { data: txns, error: tErr } = await client
    .from("transactions")
    .select("id")
    .eq("type", "sale")
    .like("description", `${PREFIX}%`);
  if (tErr) throw new Error(`cleanup read txns: ${tErr.message}`);
  const ids = [...new Set([...(txns ?? []).map((t) => Number(t.id))])];
  assert(linked.every((id) => ids.includes(id)), "every linked sale row is named E2E");
  if (ids.length) {
    const del = await client.from("transactions").delete().in("id", ids).eq("type", "sale").like("description", `${PREFIX}%`);
    if (del.error) throw new Error(`cleanup txns: ${del.error.message}`);
  }
  return { units: (units ?? []).length, txns: ids.length };
}

async function main() {
  const env = readEnv(join(process.cwd(), ".env.local"));
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) throw new Error("NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY missing from .env.local");
  const host = new URL(url).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(`refusing to run: NEXT_PUBLIC_SUPABASE_URL host is ${host}, not local`);
  }

  const client = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { email, password } = readLogin();
  const { error: authErr } = await client.auth.signInWithPassword({ email, password });
  if (authErr) throw new Error(`sign-in failed: ${authErr.message}`);
  const today = pacificToday();
  console.log(`local stack ${host}, signed in, Pacific today ${today}\n`);

  const pre = await cleanup(client);
  step("pre-clean leftovers", `${pre.units} unit(s), ${pre.txns} sale row(s)`);

  const before = await allTimeProfit(client);
  step("profit before", fmt(before));

  // 1. lot of 2 at 64.99
  const lot = must(
    await createSealedLot(client, {
      product_name: `${PREFIX}2025 Prizm Basketball Hobby`,
      year: "2025",
      manufacturer: "Panini",
      sport: "basketball",
      product_type: "hobby",
      qty: 2,
      cost_per_unit: "64.99",
      acquired_on: today,
    }),
    "create lot",
  );
  assert(lot.units.length === 2 && lot.units.every((u) => u.lot_id === lot.lot_id), "2 units share one lot_id");
  step("create lot 2 × $64.99", `lot ${lot.lot_id.slice(0, 8)}…, units ${lot.units.map((u) => u.id).join(", ")}`);

  // 2. edit one unit
  const u1 = must(await updateSealedUnit(client, lot.units[0].id, { est_value: "90", location: "E2E shelf" }), "edit unit");
  assert(u1.unit.est_value === 9000 && u1.unit.est_value_source === "manual" && u1.unit.location === "E2E shelf", "unit edit stored");
  step("edit unit est/location", `est ${fmt(u1.unit.est_value!)} (${u1.unit.est_value_source}), ${u1.unit.location}`);

  // 3. edit the lot
  const le = must(await updateSealedLot(client, lot.lot_id, { product_name: `${PREFIX}2025 Prizm Basketball Hobby Box` }), "edit lot");
  assert(le.units.every((u) => u.product_name.endsWith("Hobby Box")), "lot rename hit every unit");
  step("edit lot name", `${le.units.length} unit(s) → "${le.units[0].product_name}"`);

  // 4. sell the whole lot at 100 per unit
  const sale = must(await sellSealedLot(client, lot.lot_id, { sold_price: "100.00", sold_platform: "ebay" }), "sell lot");
  const [saleRow] = psql(`select qty || '|' || item_amount || '|' || net_cash from transactions where id = ${sale.sale_transaction_id}`).split("\n");
  assert(saleRow === "2|200.00|200.00", `lot sale row qty 2, $200.00 (got ${saleRow})`);
  assert(sale.units.every((u) => u.status === "sold" && u.sale_transaction_id === sale.sale_transaction_id), "both units sold to that row");
  step("sell lot 2 × $100.00 (ebay)", `txn ${sale.sale_transaction_id}: qty|item|net = ${saleRow}`);

  // 5. single unit at 10, sold for 25 via updateSealedUnit
  const single = must(
    await createSealedLot(client, {
      product_name: `${PREFIX}2025 Topps Chrome Blaster`,
      product_type: "blaster",
      qty: 1,
      cost_per_unit: "10.00",
      acquired_on: today,
    }),
    "create single",
  );
  assert(single.lot_id != null && single.units.length === 1, "single unit has a lot_id");
  const sold = must(
    await updateSealedUnit(client, single.units[0].id, { status: "sold", sold_price: "25.00", sold_platform: "ebay" }),
    "sell single",
  );
  assert(sold.unit.status === "sold" && sold.unit.sale_transaction_id != null, "single sold");
  step("single $10.00 sold $25.00", `unit ${sold.unit.id}, txn ${sold.unit.sale_transaction_id}`);

  // 6. profit delta
  const after = await allTimeProfit(client);
  const expected = 20000 - 12998 + (2500 - 1000);
  step("profit after", fmt(after));
  step("delta (dashboard functions)", `${fmt(after - before)} (expected ${fmt(expected)})`);
  assert(after - before === expected, `profit delta ${after - before} === ${expected}`);

  // 7. same figure in raw SQL
  const saleIds = [sale.sale_transaction_id, sold.unit.sale_transaction_id!];
  const sqlCents = Number(
    psql(
      `select ((select sum(net_cash) from transactions where id in (${saleIds.join(",")}))
             - (select sum(acquisition_cost) from sealed_products where sale_transaction_id in (${saleIds.join(",")}))) * 100`,
    ),
  );
  step("delta (raw SQL)", `${fmt(sqlCents)}`);
  assert(sqlCents === expected, `SQL delta ${sqlCents} === ${expected}`);

  // 8. delete the units; sales must remain
  const d1 = must(await deleteSealedLot(client, lot.lot_id), "delete lot");
  const d2 = must(await deleteSealedUnit(client, single.units[0].id), "delete unit");
  assert(d1.deleted === 2 && d1.hadSold && d2.deleted === 1 && d2.hadSold, "deleted counts + hadSold");
  const leftUnits = Number(psql(`select count(*) from sealed_products where product_name like 'E2E %'`));
  const leftTxns = Number(psql(`select count(*) from transactions where id in (${saleIds.join(",")})`));
  assert(leftUnits === 0, "sealed rows gone");
  assert(leftTxns === 2, "sale rows remain");
  const orphaned = await allTimeProfit(client);
  step("delete lot + unit", `deleted ${d1.deleted}+${d2.deleted}, hadSold ${d1.hadSold}/${d2.hadSold}; sealed left ${leftUnits}, sales left ${leftTxns}`);
  step("profit, sales now unlinked", `${fmt(orphaned)} (missing cost: +${fmt(orphaned - after)})`);
  assert(orphaned - after === 12998 + 1000, "unlinked sales lose their cost");

  // 9. remove the test sale rows (local only) so the run is repeatable
  const post = await cleanup(client);
  const final = await allTimeProfit(client);
  step("cleanup test sales", `${post.units} unit(s), ${post.txns} sale row(s); profit ${fmt(final)}`);
  assert(post.txns === 2 && final === before, "back to the starting profit");

  console.log(`\nPASS: ${rows.length} steps, delta ${fmt(expected)} matched by dashboard functions and SQL.`);
}

main().catch((err) => {
  console.error(`\nFAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

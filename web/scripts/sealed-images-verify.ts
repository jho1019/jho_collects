// Read-only check of sealed product photos on the LOCAL stack. Run from web/:
//
//   npx tsx scripts/sealed-images-verify.ts
//
// Signed in as the local owner (anon key + session, RLS applies). Refuses
// unless NEXT_PUBLIC_SUPABASE_URL is 127.0.0.1 / localhost. Writes nothing.
//
// 1. Key parity: lib/sealed-images/key.ts vs the SQL sealed_product_key()
//    on edge cases and on every stored product_name.
// 2. Per distinct sealed_products.product_key: the winner from
//    sealed_display_images (source + path), proven to exist by a signed URL
//    + HEAD (status 200, content-type image/webp) for main and thumb.
// 3. loadDisplayImages() over the real units: one row per Sealed-tab group.
// Exits 1 on any mismatch or missing object.

import { sealedProductKey } from "../lib/sealed-images/key";
import { BUCKET } from "../lib/sealed-images/constants";
import { loadDisplayImages } from "../lib/sealed-images/store";
import { localSignedInClient } from "./sealed-images-local";

const PARITY_CASES = [
  "2025-26 Panini Prizm Basketball Hobby Box",
  "  2026   Topps  Heritage Football Mega Box  ",
  "POKÉMON TCG: 30th Celebration Booster Bundle",
  "Pokémon TCG\tElite  Trainer\nBox",
  "\tLeading tab stays",
  "Straße ÀÉÎÕÜ Ñ",
  "a\u001cb\u0085c d　e",
  "zero﻿width",
  "İstanbul ΣΑΣ",
  "",
];

async function main() {
  const { client } = await localSignedInClient();
  let bad = 0;
  const fail = (msg: string) => {
    bad++;
    console.log(`FAIL ${msg}`);
  };

  // ---- 1. key parity
  const { data: products, error: pe } = await client
    .from("sealed_products")
    .select("id, lot_id, product_name, product_key, hide_stock_image")
    .order("id");
  if (pe) throw new Error(`sealed_products: ${pe.message}`);
  const names = [...PARITY_CASES, ...new Set((products ?? []).map((p) => String(p.product_name)))];
  let parityOk = 0;
  for (const n of names) {
    const { data, error } = await client.rpc("sealed_product_key", { p: n });
    if (error) {
      fail(`sealed_product_key rpc: ${error.message}`);
      continue;
    }
    if (data === sealedProductKey(n)) parityOk++;
    else fail(`key parity ${JSON.stringify(n)}: sql=${JSON.stringify(data)} ts=${JSON.stringify(sealedProductKey(n))}`);
  }
  for (const p of products ?? []) {
    if (p.product_key !== sealedProductKey(String(p.product_name))) fail(`generated product_key mismatch on unit ${p.id}`);
  }
  console.log(`key parity: ${parityOk}/${names.length} names match the SQL function`);

  // ---- 2. winner per product, object exists
  const keys = [...new Set((products ?? []).map((p) => String(p.product_key)))].sort();
  const { data: disp, error: de } = await client
    .from("sealed_display_images")
    .select("product_key, upload_id, stock_id, source, storage_path, thumb_path");
  if (de) throw new Error(`sealed_display_images: ${de.message}`);
  const byKey = new Map((disp ?? []).map((d) => [String(d.product_key), d]));

  const head = async (path: string): Promise<string> => {
    const { data, error } = await client.storage.from(BUCKET).createSignedUrl(path, 60);
    if (error || !data) return `no signed url (${error?.message})`;
    const r = await fetch(data.signedUrl, { method: "HEAD" });
    const type = r.headers.get("content-type") ?? "";
    return r.status === 200 && type.startsWith("image/webp") ? "ok" : `HTTP ${r.status} ${type}`;
  };

  const table: Record<string, string | number>[] = [];
  for (const k of keys) {
    const d = byKey.get(k);
    if (!d) {
      table.push({ product_key: k, source: "none", path: "", main: "", thumb: "" });
      continue;
    }
    const [main, thumb] = await Promise.all([head(String(d.storage_path)), head(String(d.thumb_path))]);
    if (main !== "ok") fail(`${k}: main ${main}`);
    if (thumb !== "ok") fail(`${k}: thumb ${thumb}`);
    table.push({ product_key: k, source: String(d.source), path: String(d.storage_path).replace(/^[^/]+\//, "<uid>/"), main, thumb });
  }
  console.table(table);
  const catalogOnly = [...byKey.keys()].filter((k) => !keys.includes(k));
  if (catalogOnly.length) console.log(`stock rows with no sealed unit (catalog only): ${catalogOnly.join(", ")}`);

  // ---- 3. the Sealed-tab read path
  const groups = await loadDisplayImages(
    client,
    (products ?? []).map((p) => ({
      id: Number(p.id),
      lot_id: (p.lot_id as string | null) ?? null,
      product_key: String(p.product_key),
      hide_stock_image: p.hide_stock_image === true,
    })),
  );
  const withImage = [...groups.values()].filter(Boolean).length;
  console.log(`loadDisplayImages: ${groups.size} groups, ${withImage} with an image, ${groups.size - withImage} without`);

  console.log(bad ? `\nFAILED (${bad})` : "\nALL OK");
  await client.auth.signOut();
  if (bad) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

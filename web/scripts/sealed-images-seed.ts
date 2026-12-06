// Seed STOCK sealed product photos into the LOCAL stack only. Run from web/:
//
//   npx tsx scripts/sealed-images-seed.ts [manifest.json]
//
// Manifest (default /workspace/sealed-photos/manifest.json):
//   [{ product_name, source_url, file, retailer?, matched: true|false, note? }]
//
// For each matched entry: the same pipeline as an owner upload
// (lib/sealed-images/process.ts: magic bytes, EXIF orientation baked,
// metadata stripped, <=600 px WebP + 96 px thumb), uploaded to
// <user_id>/sealed/stock/<uuid>[_t].webp and saved with put_sealed_image
// (source='stock', source_url recorded). Signed in as the local owner (anon
// key + session, RLS applies; never the service role). Refuses to run
// unless NEXT_PUBLIC_SUPABASE_URL is 127.0.0.1 / localhost.
//
// Idempotent: a re-run replaces the same (product_key, 'stock') rows and
// deletes the replaced objects. Unmatched entries are skipped and listed.
// A stock row does not need a sealed_products row (stock is catalog).

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { sealedProductKey } from "../lib/sealed-images/key";
import { processSealedImage } from "../lib/sealed-images/process";
import { storeProcessedSealed } from "../lib/sealed-images/store";
import { localSignedInClient } from "./sealed-images-local";

type Entry = { product_name?: unknown; source_url?: unknown; file?: unknown; retailer?: unknown; matched?: unknown; note?: unknown };

const DEFAULT_MANIFEST = "/workspace/sealed-photos/manifest.json";

async function main() {
  const manifestPath = process.argv[2] ?? DEFAULT_MANIFEST;
  const entries = JSON.parse(readFileSync(manifestPath, "utf8")) as Entry[];
  if (!Array.isArray(entries)) throw new Error(`${manifestPath}: expected a JSON array`);

  const { client, userId } = await localSignedInClient();
  console.log(`manifest: ${manifestPath} (${entries.length} entries); signed in as the local owner`);

  const done: { key: string; main: number; thumb: number; dims: string; replaced: boolean }[] = [];
  const skipped: { name: string; why: string }[] = [];
  let failed = 0;

  for (const e of entries) {
    const name = typeof e.product_name === "string" ? e.product_name : "";
    if (e.matched !== true) {
      skipped.push({ name: name || "(no name)", why: typeof e.note === "string" ? `unmatched: ${e.note}` : "unmatched" });
      continue;
    }
    const key = sealedProductKey(name);
    if (!key || typeof e.file !== "string") {
      skipped.push({ name: name || "(no name)", why: "matched but no product_name / file" });
      continue;
    }
    try {
      const image = await processSealedImage(new Uint8Array(readFileSync(e.file)));
      const r = await storeProcessedSealed(client, {
        userId,
        productKey: key,
        source: "stock",
        image,
        sourceUrl: typeof e.source_url === "string" ? e.source_url : null,
        filename: basename(e.file),
      });
      if (!r.ok) throw new Error(r.error);
      done.push({
        key,
        main: image.main.bytes.length,
        thumb: image.thumb.bytes.length,
        dims: `${image.main.width}×${image.main.height} / ${image.thumb.width}×${image.thumb.height}`,
        replaced: r.value.replaced,
      });
    } catch (err) {
      failed++;
      console.error(`FAIL ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log("");
  console.table(
    done.map((d) => ({ product_key: d.key, main_bytes: d.main, thumb_bytes: d.thumb, "dims main / thumb": d.dims, replaced: d.replaced })),
  );
  if (skipped.length) {
    console.log(`skipped ${skipped.length}:`);
    for (const s of skipped) console.log(`  - ${s.name} (${s.why})`);
  }
  console.log(`\nstored ${done.length}, skipped ${skipped.length}, failed ${failed}`);
  await client.auth.signOut();
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

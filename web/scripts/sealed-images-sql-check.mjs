// Throwaway SQL check for schema/034_sealed_images.sql against the LOCAL
// Supabase stack only (docker container supabase_db_jho-collects-local).
// Run from web/:   node scripts/sealed-images-sql-check.mjs
//
// Everything runs in ONE transaction that ends in ROLLBACK: it re-runs the
// migration twice (idempotency), creates two throwaway auth users, and
// checks the key function, the paths check, the guard, put_sealed_image,
// the rename re-key trigger, the view, and RLS isolation (table + storage).
// No row is left behind. Prints PASS/FAIL lines; exits 1 on any FAIL.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CONTAINER = "supabase_db_jho-collects-local";
const here = dirname(fileURLToPath(import.meta.url));
const migration = readFileSync(join(here, "..", "..", "schema", "034_sealed_images.sql"), "utf8");

const A = "0a0a0a0a-0000-4000-8000-0000000000a1";
const B = "0b0b0b0b-0000-4000-8000-0000000000b2";
const LOT = "0c0c0c0c-0000-4000-8000-0000000000c3";
const sha = "a".repeat(64);
const as = (uid) => `set local role authenticated; set local request.jwt.claims = '{"sub":"${uid}","role":"authenticated"}';`;
const asPostgres = "reset role; set local request.jwt.claims = '';";

// Expect an error: run `stmt` in a sub-block; PASS iff it raises.
const raises = (name, stmt) => `do $chk$ begin
  begin ${stmt}; raise notice 'FAIL: % (no error)', ${q(name)};
  exception when others then raise notice 'PASS: % (%)', ${q(name)}, left(sqlerrm, 90); end;
end $chk$;`;
const check = (name, cond) => `do $chk$ begin
  if (${cond}) then raise notice 'PASS: %', ${q(name)}; else raise notice 'FAIL: %', ${q(name)}; end if;
end $chk$;`;
function q(s) {
  return `'${s.replace(/'/g, "''")}'`;
}
const put = (key, source, uuid, extra = "") =>
  `select * from put_sealed_image(${q(key)}, '${source}', '${A}/sealed/${source}/${uuid}.webp', '${A}/sealed/${source}/${uuid}_t.webp', 600, 400, 1234, '${sha}'${extra})`;

const sql = `
\\set ON_ERROR_STOP 1
set client_min_messages = notice;
begin;
-- idempotency: the whole migration twice more, inside this transaction
set local client_min_messages = warning;
${migration}
${migration}
set local client_min_messages = notice;
${check("migration re-ran twice in-transaction", "true")}

-- key function
${check("key: trim + collapse + lower", `sealed_product_key('  2025-26 Panini  Prizm   Hobby ') = '2025-26 panini prizm hobby'`)}
${check("key: accents lower-cased", `sealed_product_key('POKÉMON  TCG') = 'pokémon tcg'`)}
${check("key: tab/newline/NBSP collapse", `sealed_product_key(E'Topps\\tChrome\\n\\nHanger' || chr(160) || 'Pack') = 'topps chrome hanger pack'`)}
${check("key: btrim strips spaces only", `sealed_product_key(E'\\tBowman') = ' bowman'`)}
${check("key: U+001C/U+0085 are whitespace, U+FEFF is not", `sealed_product_key('a' || chr(28) || 'b' || chr(133) || 'c') = 'a b c' and sealed_product_key('a' || chr(65279) || 'b') = 'a' || chr(65279) || 'b'`)}
${check("key: is immutable", `(select provolatile from pg_proc where proname = 'sealed_product_key') = 'i'`)}

-- two throwaway users
insert into auth.users (id, aud, role, email) values
  ('${A}', 'authenticated', 'authenticated', 'sealed-check-a@example.invalid'),
  ('${B}', 'authenticated', 'authenticated', 'sealed-check-b@example.invalid');

${as(A)}
insert into sealed_products (lot_id, product_name, product_type) values
  ('${LOT}', 'Check  Box Alpha', 'hobby'), ('${LOT}', 'Check  Box Alpha', 'hobby'),
  (null, 'Check Box Beta', 'blaster'), (null, 'Check Box Beta', 'blaster'),
  (null, 'Check Box Gamma', 'pack');
${check("product_key generated", `(select count(*) from sealed_products where product_key = 'check box alpha') = 2`)}
${check("hide_stock_image defaults false", `not exists (select 1 from sealed_products where product_name like 'Check%' and hide_stock_image)`)}

${put("Check Box Alpha", "upload", "a1")};
${put("check box alpha", "stock", "a2", ", 'https://example.invalid/alpha'")};
${check("put: stored normalized key, two rows", `(select count(*) from sealed_images where product_key = 'check box alpha') = 2`)}
${check("put replace returns old paths", `(select old_storage_path = '${A}/sealed/upload/a1.webp' and replaced from (${put("check box alpha", "upload", "a3")}) x)`)}
${check("put replace kept one upload row", `(select count(*) from sealed_images where product_key = 'check box alpha' and source = 'upload') = 1`)}
${check("view: upload wins", `(select source = 'upload' and storage_path = '${A}/sealed/upload/a3.webp' and stock_id is not null from sealed_display_images where product_key = 'check box alpha')`)}

-- paths / columns checks
${raises("paths: other owner's folder refused", `insert into sealed_images (product_key, source, storage_path, thumb_path, width, height, bytes, sha256) values ('check box gamma', 'upload', '${B}/sealed/upload/x.webp', '${B}/sealed/upload/x_t.webp', 1, 1, 1, '${sha}')`)}
${raises("paths: incoming/ refused", `insert into sealed_images (product_key, source, storage_path, thumb_path, width, height, bytes, sha256) values ('check box gamma', 'upload', '${A}/sealed/incoming/x.webp', '${A}/sealed/upload/x_t.webp', 1, 1, 1, '${sha}')`)}
${raises("paths: outside sealed/ refused", `insert into sealed_images (product_key, source, storage_path, thumb_path, width, height, bytes, sha256) values ('check box gamma', 'upload', '${A}/cards/x.webp', '${A}/sealed/upload/x_t.webp', 1, 1, 1, '${sha}')`)}
${raises("key must be normalized", `insert into sealed_images (product_key, source, storage_path, thumb_path, width, height, bytes, sha256) values ('Check Box Gamma', 'upload', '${A}/sealed/upload/g.webp', '${A}/sealed/upload/g_t.webp', 1, 1, 1, '${sha}')`)}
${raises("source_url only on stock", `${put("check box gamma", "upload", "g1", ", 'https://x.invalid'")}`)}
${raises("mime must be webp", `insert into sealed_images (product_key, source, storage_path, thumb_path, width, height, bytes, sha256, mime) values ('check box gamma', 'upload', '${A}/sealed/upload/g2.webp', '${A}/sealed/upload/g2_t.webp', 1, 1, 1, '${sha}', 'image/jpeg')`)}

-- guard
${raises("guard: product_key not directly writable", `update sealed_images set product_key = 'check box gamma' where product_key = 'check box alpha' and source = 'stock'`)}
${raises("guard: source immutable", `update sealed_images set source = 'stock' where product_key = 'check box alpha' and source = 'upload'`)}

-- rename follows (multi-row lot update)
update sealed_products set product_name = 'Check Box Alpha Prime' where lot_id = '${LOT}';
${check("rename: lot rename moved both photos", `(select count(*) from sealed_images where product_key = 'check box alpha prime') = 2 and not exists (select 1 from sealed_images where product_key = 'check box alpha')`)}
update sealed_products set product_name = 'CHECK  box alpha PRIME' where lot_id = '${LOT}';
${check("rename: same key (case/space only) is a no-op", `(select count(*) from sealed_images where product_key = 'check box alpha prime') = 2`)}

-- rename while another unit keeps the old key: photo stays
${put("check box beta", "stock", "b1", ", 'https://example.invalid/beta'")};
update sealed_products set product_name = 'Check Box Beta 2' where id = (select min(id) from sealed_products where product_key = 'check box beta');
${check("rename: other unit still on old key → photo stays", `exists (select 1 from sealed_images where product_key = 'check box beta') and not exists (select 1 from sealed_images where product_key = 'check box beta 2')`)}

-- rename into a key that already has a stock row: existing wins, upload moves
${put("check box gamma", "stock", "g3", ", 'https://example.invalid/gamma'")};
${put("check box gamma", "upload", "g4")};
${put("check box delta", "stock", "d1", ", 'https://example.invalid/delta'")};
update sealed_products set product_name = 'Check Box Delta' where product_key = 'check box gamma';
${check("rename collision: existing delta stock wins", `(select storage_path from sealed_images where product_key = 'check box delta' and source = 'stock') = '${A}/sealed/stock/d1.webp'`)}
${check("rename collision: gamma upload moved, gamma stock deleted", `(select storage_path from sealed_images where product_key = 'check box delta' and source = 'upload') = '${A}/sealed/upload/g4.webp' and not exists (select 1 from sealed_images where product_key = 'check box gamma')`)}

-- hide flag
update sealed_products set hide_stock_image = true where lot_id = '${LOT}';
${check("hide flag writes to every unit of the lot", `(select bool_and(hide_stock_image) from sealed_products where lot_id = '${LOT}')`)}

-- RLS: B sees nothing of A and cannot write as A
${as(B)}
${check("RLS: B sees no A sealed_images", `(select count(*) from sealed_images) = 0`)}
${check("RLS: B sees no A display rows", `(select count(*) from sealed_display_images) = 0`)}
${raises("RLS: B cannot put a row for A", `${put("check box alpha prime", "upload", "x9", `, null, null, '${A}'`)}`)}
delete from sealed_images where product_key like 'check box%';
update sealed_images set width = 1 where product_key like 'check box%';
-- (A's rows are re-counted below, as A: still 5, unchanged)
${raises("storage: B cannot write into A's folder", `insert into storage.objects (bucket_id, name) values ('sealed-images', '${A}/sealed/incoming/x')`)}
insert into storage.objects (bucket_id, name) values ('sealed-images', '${B}/sealed/incoming/ok');
${check("storage: B can write its own folder", `exists (select 1 from storage.objects where name = '${B}/sealed/incoming/ok')`)}

${as(A)}
${check("storage: A cannot see B's object", `not exists (select 1 from storage.objects where name = '${B}/sealed/incoming/ok')`)}
${check("RLS: A still has its rows after B's delete/update", `(select count(*) from sealed_images where product_key like 'check box%') = 5 and not exists (select 1 from sealed_images where product_key like 'check box%' and width = 1)`)}

${asPostgres}
${check("bucket: private, 15 MiB, image types", `(select not public and file_size_limit = 15728640 and allowed_mime_types @> array['image/heic','image/webp'] from storage.buckets where id = 'sealed-images')`)}
${check("sealed_inventory view unchanged (still selectable)", `(select units_on_hand >= 0 from sealed_inventory) is not false`)}
rollback;
${check("rollback left no rows", `not exists (select 1 from sealed_images where product_key like 'check box%') and not exists (select 1 from auth.users where id in ('${A}', '${B}'))`)}
`;

const r = spawnSync("docker", ["exec", "-i", CONTAINER, "psql", "-U", "postgres", "-X", "-q", "-v", "ON_ERROR_STOP=1"], {
  input: sql,
  encoding: "utf8",
});
// RAISE NOTICE goes to stderr; keep only our PASS/FAIL lines and errors.
const lines = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.split("\n").filter((l) => /PASS|FAIL|ERROR/.test(l));
for (const l of lines) console.log(l.replace(/^.*?(PASS|FAIL|ERROR)/, "$1"));
const failed = r.status !== 0 || lines.some((l) => /FAIL|ERROR/.test(l));
if (r.status !== 0) console.log("FAIL: psql aborted (transaction rolled back)");
const passes = lines.filter((l) => /PASS/.test(l)).length;
console.log(failed ? `\nFAILED (${passes} passed)` : `\nALL PASS (${passes})`);
process.exit(failed ? 1 : 0);

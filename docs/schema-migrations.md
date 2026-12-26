# Schema migrations: repo files vs. applied history

The files in `schema/` are numbered for reading order. The live database's
history (`supabase_migrations.schema_migrations`, written by Supabase's
`apply_migration`) does **not** use the same numbers. Trust this page, not a
naive file-number to version-name match.

Source: read-only dump of the live project on 2026-11-27
(`supabase_schema_2026-11-27.md`, outside the repo).

## Drift, summarized

| Repo file | Applied as | Note |
|---|---|---|
| `001`–`005` | `core_ledger_schema`, `buyers_and_import_fields`, `cards_inventory`, `card_aliases`, `opening_stock` | Unnumbered names. Two extra applied rows (`harden_view_security_invoker`, `harden_cards_schema`) have no repo file of their own. |
| `008` | `008_find_cards_word_similarity` **and** `008b_find_cards_btrim_alias` | One file, two applied rows. |
| `014` | `014_release_notifications` **and** `014b_release_notifications_hardening` | One file, two applied rows. |
| `015_shows.sql` | `015a` … `015i` | Split into nine rows on apply. |
| `017`, `019` | two applied rows each | `buying_list_tables` + `buying_targets_views`; `buying_list_image` + `buying_targets_image_path`. |
| `022_releases_image_purchase.sql` | `releases_image_purchase` (20260930021853) | Unnumbered. |
| `023_database_timezone.sql` | **`022_database_timezone`** (20261009082817) | Off by one. Last recorded migration. |
| `024_ebay_api.sql` | **not recorded** | Applied by hand in the SQL editor; objects are live. |
| `025_card_inventory_fields.sql` | **not recorded** | Applied by hand in the SQL editor; objects are live. |
| `026_profit_views.sql` | not applied | Separate work; still unapplied and untouched. |
| `027_inventory.sql` | `027_inventory` (20261127193357) | Applied in prod after the 2026-11-27 dump. |
| `028_sealed_products.sql` | `028_sealed_products` (20261128103608) | Applied in prod on 2026-11-28. |
| `029_inventory_locations.sql` | `029_inventory_locations` (20261128110343) | Applied in prod on 2026-11-28. |
| `030_ebay_listing_actions.sql` | `030_ebay_listing_actions` (20261128152519) | Applied in prod on 2026-11-28. eBay listings tool phase 1 (PR #50). |
| `031_comps_history.sql` | `031_comps_history` (20261128152523) | Applied in prod on 2026-11-28. Comps history (PR #51). |
| `032_comps_source_cardladder.sql` | not applied | Allows `comps_history.source = 'cardladder'` and backfills ids 11–20. Needs 031. Do not apply without Johnny's go-ahead. |
| `033_card_images.sql` | not applied | Card photos: `card_images`, `put_card_image`, `swap_card_image_sides`, `card_primary_images`; bucket DELETE policy and 15 MiB limit. Needs 031 (and 019/020). Does not need 026 or 032. Do not apply without Johnny's go-ahead. |
| `034_sealed_images.sql` | not applied in prod | Sealed product photos: `sealed_product_key()`, `sealed_products.product_key` / `hide_stock_image`, `sealed_images`, `put_sealed_image()`, rename re-key trigger, `sealed_display_images`, private `sealed-images` bucket. Needs only 028 (not 029–033). Applied to the LOCAL stack only (twice, idempotent). Apply with `apply_migration`, name `034_sealed_images`. Do not apply without Johnny's go-ahead. |
| `035_ebay_create_listings.sql` | not applied in prod | Card -> eBay listing: `listing_actions.action` allows `publish`; publish targets a card like create; `listing_actions_create_price_check` (create needs `params.price`); `listing_actions_publish_pc_guard` trigger; `listing_events.action` allows `create` / `publish` and gains `action_id` / `card_id`; new `ebay_listing_images` (Media API uploads per card/side/sha256, service role only). Needs 024 and 030. Applied to the LOCAL stack only (twice, idempotent). Apply with `apply_migration`, name `035_ebay_create_listings`. Do not apply without Johnny's go-ahead. |
| `036_buying_comp_history.sql` | not applied in prod | Buying-list comp history: `buying_list.notion_page_id` (unique when set), `comps.max_buy_price` ("Max then", `comps_max_buy_price_nonneg`) and `comps.source_url`, partial unique `comps_item_source_day_uniq` (one comp per item/source/day where `source = 'pricecharting'`; every other source, including `manual` and `ebay sold`, stays append-only — Johnny's decision, 2026-12-25, see "Applying 036"). No new table; `comps_history`, `transactions` and `buying_targets` untouched. Needs only 017. Apply with `apply_migration`, name `036_buying_comp_history`. Do not apply without Johnny's go-ahead. |

`schema_migrations` had 37 rows on 2026-11-27.

## Recording 024 and 025 as applied

> **Run at apply time, not now.** This writes to the live database. It only
> records history; it creates no objects (024 and 025 are already live).

Insert uses only `version`, `name`, `statements` — the columns every Supabase
version of this table has. Newer versions add `created_by`,
`idempotency_key` and `rollback` (the 2026-11-27 dump shows `created_by`
populated); all are nullable, so they are left out. Check first:

```sql
select column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'supabase_migrations' and table_name = 'schema_migrations'
order by ordinal_position;
```

The two versions are **synthetic**: chosen after the last recorded migration
(`20261009082817`) and before anything `apply_migration` will stamp for 027,
so history sorts in the order the objects were actually created. They do not
reflect when 024/025 were really run.

```sql
-- RUN AT APPLY TIME, NOT NOW. Records hand-applied 024 / 025; creates nothing.
insert into supabase_migrations.schema_migrations (version, name, statements)
values
  ('20261122000024', '024_ebay_api',
   array['-- applied by hand in SQL editor; see schema/024_ebay_api.sql']),
  ('20261122000025', '025_card_inventory_fields',
   array['-- applied by hand in SQL editor; see schema/025_card_inventory_fields.sql'])
on conflict (version) do nothing;

-- Expect the newest three to be 025, 024, then 022_database_timezone
-- (and 39 rows in total, if nothing else was applied since 2026-11-27).
select version, name from supabase_migrations.schema_migrations
order by version desc limit 3;
```

## Applying 027

Done: 027 is applied in prod. The steps stay as the record.

Order matters only for the history's readability; 027 itself is idempotent
and does not depend on the 024/025 rows existing.

1. Run the snippet above (record 024 and 025).
2. Apply `schema/027_inventory.sql` with Supabase `apply_migration`,
   name **`027_inventory`**, query = the file's contents verbatim. It stamps
   the current time as the version, which sorts after the synthetic
   `20261122…` rows.
3. Verify:
   ```sql
   select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'cards'
      and column_name in ('location', 'cdp_sku', 'intent');          -- 3 rows
   select tgname from pg_trigger where tgname = 'cards_pc_guard';    -- 1 row
   select tablename, policyname, roles from pg_policies
    where tablename in ('bulk_lots', 'bulk_lot_events');             -- 2 rows, {authenticated}
   ```

Do not re-apply 024 or 025 through `apply_migration`: they are live, and
recording them is the whole fix.

## Applying 028

Done: 028 is applied in prod (version 20261128103608, name 028_sealed_products).
The steps stay as the record.

1. Apply `schema/028_sealed_products.sql` with `apply_migration`, name
   **`028_sealed_products`**, query = the file's contents verbatim. It is
   idempotent and needs only 027 and the earlier files. 026 is not required.
2. Verify:
   ```sql
   select relrowsecurity from pg_class where relname = 'sealed_products';  -- true
   select policyname, roles from pg_policies
    where tablename = 'sealed_products';               -- own_sealed_products, {authenticated}
   select tgname from pg_trigger
    where tgname in ('sealed_products_pc_guard', 'sealed_products_set_updated_at');  -- 2 rows
   select * from sealed_inventory;                     -- one row, zeroes, estimated_value null
   ```

## Applying 029

Done: 029 is applied in prod (version 20261128110343, name 029_inventory_locations).
The steps stay as the record. The seed found no locations in use yet, so the
table started empty. 029 reads `cards.location` and `bulk_lots` (both from
027) and does not depend on 028.

1. Apply `schema/029_inventory_locations.sql` with Supabase `apply_migration`,
   name **`029_inventory_locations`**, query = the file's contents verbatim.
   Safe to run twice; the seed is `on conflict do nothing`.
2. Verify:
   ```sql
   select tablename, policyname, roles from pg_policies
    where tablename = 'inventory_locations';                         -- 1 row, {authenticated}
   select indexname from pg_indexes
    where indexname = 'inventory_locations_name_uniq';              -- 1 row
   select count(*) from inventory_locations;                         -- one per distinct spot in use
   ```

The web app works before this is applied: the inventory page falls back to
the distinct locations of cards and bulk lots, and "+ Add spot" keeps the new
name on the card only (see docs/DECISIONS.md, "Location spots are a small
table").

## Applying 030

Done: 030 is applied in prod (version 20261128152519, name 030_ebay_listing_actions).
The steps stay as the record. It needs 024 and 027 (both live) and does not
need 026, 028 or 029. No eBay calls were made; the executor (phase 2) is
not built yet. Verified in prod: tables `listing_actions` and
`listing_action_events`, view `listing_action_batches`, triggers
`listing_actions_pc_guard` / `_state_guard` / `_log_event` / `_no_delete` and
`listing_action_events_no_change` / `_no_truncate`, functions
`listing_action_claim` / `listing_action_finish`; RLS on both tables and no
anon grants on them or the view; `ebay_listings` has the new columns and
`sku` is nullable. Rolled-back probes: a bad status transition and a pc
reprice were rejected (23514, the latter naming the personal collection), a
pc end was allowed; probes left 0 rows.

1. Apply `schema/030_ebay_listing_actions.sql` with `apply_migration`, name
   **`030_ebay_listing_actions`**, query = the file's contents verbatim. It
   is idempotent. It adds a `unique (environment, listing_id)` constraint on
   `ebay_listings`, which is empty in prod, so it cannot collide.
2. Verify:
   ```sql
   select is_nullable from information_schema.columns
    where table_name = 'ebay_listings' and column_name = 'sku';          -- YES
   select tgname from pg_trigger where tgrelid = 'listing_actions'::regclass and not tgisinternal;
     -- listing_actions_log_event, _no_delete, _pc_guard, _state_guard
   select policyname, roles, cmd from pg_policies where tablename = 'listing_actions';
     -- own_listing_actions_select, {authenticated}, SELECT
   select * from listing_action_batches;                                 -- 0 rows
   ```

## Applying 031

Done: 031 is applied in prod (version 20261128152523, name 031_comps_history).
The steps stay as the record. It needs 027 and does not need 026, 028, 029
or 030 (it uses none of 030's objects). Verified in prod: table
`comps_history`, view `comps_latest`, triggers `comps_history_sync_card` and
`comps_history_set_updated_at`; RLS on, no anon grants on the table or view.
Rolled-back probes: a `manual` card value was not overwritten, a 100 → 115
snapshot showed `pct_change` 15.00; probes left 0 rows, and
cards / bulk_lots / transactions were still 95 / 4 / 51.

1. Apply `schema/031_comps_history.sql` with `apply_migration`, name
   **`031_comps_history`**, query = the file's contents verbatim. Safe to
   run twice. It adds an always-true `unique (id, user_id)` to `cards`
   (`cards_id_user_uniq`) and changes no rows.
2. Verify:
   ```sql
   select relrowsecurity from pg_class where relname = 'comps_history';   -- true
   select policyname, roles from pg_policies
    where tablename = 'comps_history';            -- own_comps_history, {authenticated}
   select conname from pg_constraint
    where conname in ('cards_id_user_uniq', 'comps_history_card_owner_fk',
                      'comps_history_card_source_day_uniq');             -- 3 rows
   select tgname from pg_trigger
    where tgname in ('comps_history_sync_card', 'comps_history_set_updated_at');  -- 2 rows
   select reloptions from pg_class where relname = 'comps_latest';       -- {security_invoker=on}
   select count(*) from comps_history;                                   -- 0
   ```

See `docs/comps-history.md` for Bowser's upsert and the 15% query.

## Applying 032

> **Not applied.** Do not apply without Johnny's go-ahead. Needs 031
> (applied, 20261128152523). Does not need 026 (still unapplied) and uses
> none of its objects; 026 keeps its number and 032 is simply the next file.

Prod was read (read-only) on 2026-12-01 before this was written:
`comps_history` had 17 rows, ids 4–20; ids 4–10 `pricecharting`, ids 11–20
`other` with Card Ladder notes (cards 104–113, `computed_on` 2026-12-01). No
other row mentions Card Ladder and no `cardladder` row exists, so
`unique (card_id, source, computed_on)` cannot collide.

1. Apply `schema/032_comps_source_cardladder.sql` with `apply_migration`,
   name **`032_comps_source_cardladder`**, query = the file's contents
   verbatim. One apply is one transaction; the check is widened before the
   backfill. Safe to run twice (the second run updates 0 rows).
2. Verify:
   ```sql
   select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'comps_history_source_check';     -- list includes 'cardladder'
   select id, card_id, source from comps_history
    where id between 11 and 20 order by id;           -- 10 rows, all cardladder
   select id, source from comps_history
    where id between 4 and 10 order by id;            -- 7 rows, all pricecharting (unchanged)
   select source, count(*) from comps_history group by 1;
     -- cardladder 10, pricecharting 7 (if nothing else was written since)
   select id, est_value_source from cards
    where id between 104 and 113 order by id;         -- 10 rows, all cardladder (031 trigger)
   ```

## Applying 033

> **Not applied.** Do not apply without Johnny's go-ahead. Needs 031
> (`cards_id_user_uniq`, applied 20261128152523) and the `card-images`
> bucket and policies from 019/020 (live). Does **not** depend on 026 (still
> unapplied) or 032 (on main, still unapplied); it uses none of their
> objects, and it was verified on PGlite both with and without 032 applied.

Prod was read (read-only) on 2026-12-01 before this was written: no
`card_images` table, one private bucket `card-images` with 8 objects under
`<user_id>/buying/` and `<user_id>/releases/`, no `file_size_limit`, and
storage policies for SELECT / INSERT / UPDATE only (no DELETE).

1. Apply `schema/033_card_images.sql` with `apply_migration`, name
   **`033_card_images`**, query = the file's contents verbatim. Safe to run
   twice (the second run changes nothing). It creates no rows.
2. Verify:
   ```sql
   select relrowsecurity from pg_class where relname = 'card_images';      -- true
   select policyname, roles, cmd from pg_policies
    where tablename = 'card_images';               -- own_card_images, {authenticated}, ALL
   select conname, condeferrable, condeferred from pg_constraint
    where conname in ('card_images_card_side_source_uniq', 'card_images_storage_path_uniq',
                      'card_images_card_owner_fk', 'card_images_paths_in_card_folder');
     -- 4 rows; the side/source one is deferrable = true, deferred = false
   select proname from pg_proc
    where proname in ('put_card_image', 'swap_card_image_sides', 'card_images_guard');  -- 3 rows
   select reloptions from pg_class where relname = 'card_primary_images';  -- {security_invoker=on}
   select file_size_limit, allowed_mime_types from storage.buckets
    where id = 'card-images';                      -- 15728640, null (GIF still allowed for buying/releases)
   select policyname, cmd from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
    order by policyname;                           -- adds own_card_images_delete, DELETE
   select count(*) from card_images;               -- 0
   select count(*) from storage.objects where bucket_id = 'card-images';  -- 8 (unchanged)
   ```
3. Nothing else is needed for the app: before 033 the inventory page shows
   empty thumbs and the photo routes return errors; after it they work.

## Applying 035

> **Not applied in prod.** Do not apply without Johnny's go-ahead. Needs 024
> and 030 (both live). Independent of 031–034, though the create executor
> also needs 033 for photos.

1. Apply `schema/035_ebay_create_listings.sql` with `apply_migration`, name
   **`035_ebay_create_listings`**, query = the file's contents verbatim. Safe
   to run twice. It writes no rows.
2. Verify:
   ```sql
   select conname, pg_get_constraintdef(oid) from pg_constraint
    where conname in ('listing_actions_action_check', 'listing_actions_target_check',
                      'listing_actions_create_price_check', 'listing_events_action_check');
     -- action check includes 'publish'; target check: create, publish -> sku or card_id;
     -- listing_events: end, create, publish
   select tgname from pg_trigger where tgname = 'listing_actions_publish_pc_guard';  -- 1 row
   select column_name from information_schema.columns
    where table_name = 'listing_events' and column_name in ('action_id', 'card_id');  -- 2 rows
   select relrowsecurity from pg_class where relname = 'ebay_listing_images';         -- true
   ```

## Applying 036

> **Not applied in prod.** Do not apply without Johnny's go-ahead. Needs only
> 017 (live). Independent of 026 and 031–035; it does not touch
> `comps_history`, `transactions` or the `buying_targets` view.

Prod was read (read-only) on 2026-12-25 before this was written: all 7
`comps` rows are `source = 'manual'`, so `comps_item_source_day_uniq` (which
covers only `source = 'pricecharting'`) builds cleanly.

> **Decision (Johnny, 2026-12-25): the index is narrowed to
> `source = 'pricecharting'`.** The `comp-entry` skill writes pasted sold
> prices as one row per observation with `source = 'ebay sold'`; with the
> narrowed predicate, several same-day `ebay sold` comps for one card log
> cleanly instead of failing with `23505`. Only `pricecharting` is
> one-per-item-per-day (re-running an import updates the day's row by id);
> every other source (`manual`, `ebay sold`, `130point`, ..., null) is
> append-only. `IMPORT_SOURCES` in `web/lib/buying/comps-api.ts` matches the
> predicate — change both together.

Pre-flight, immediately before applying — must return 0 rows:

```sql
select buying_list_id, source, observed_on, count(*) from comps
 where source = 'pricecharting'
 group by 1, 2, 3 having count(*) > 1;
```

1. Apply `schema/036_buying_comp_history.sql` with `apply_migration`, name
   **`036_buying_comp_history`**, query = the file's contents verbatim. Safe
   to run twice (the second run changes nothing). It writes no rows.
2. Verify:
   ```sql
   select table_name, column_name, data_type, numeric_precision, numeric_scale
     from information_schema.columns
    where (table_name = 'buying_list' and column_name = 'notion_page_id')
       or (table_name = 'comps' and column_name in ('max_buy_price', 'source_url'))
    order by 1, 2;
     -- 3 rows: buying_list.notion_page_id text; comps.max_buy_price numeric(10,2);
     -- comps.source_url text
   select pg_get_constraintdef(oid) from pg_constraint
    where conname = 'comps_max_buy_price_nonneg';
     -- CHECK (((max_buy_price IS NULL) OR (max_buy_price >= (0)::numeric)))
   select indexname, indexdef from pg_indexes
    where indexname in ('buying_list_notion_page_id_uniq', 'comps_item_source_day_uniq');
     -- 2 rows, both UNIQUE and partial:
     --   buying_list_notion_page_id_uniq: ... WHERE (notion_page_id IS NOT NULL)
     --   comps_item_source_day_uniq:      ... (buying_list_id, source, observed_on)
     --                                    WHERE (source = 'pricecharting'::text)
   select count(*) from comps;                      -- 7 (unchanged)
   select count(*) from buying_list where notion_page_id is not null;  -- 0 until the seed runs
   ```
3. Only after this is applied may `web/scripts/seed-buying-ohtani.ts` run with
   `--execute`; before it, the script's dry run reports "migration 036 not
   applied" and `--execute` refuses.

## New migrations from here

Name the file `NNN_description.sql` and apply it with `apply_migration` using
the same `NNN_description` name, so repo and history agree from 027 on.

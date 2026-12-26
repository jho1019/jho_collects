-- 036_buying_comp_history.sql — Notion Buy List sync key and per-comp
-- "Max then" history on the buying list.
--
-- NOT the ledger: nothing here touches `transactions`, so net_cash and every
-- cash figure are unchanged. Also not `comps_history` (031, valuations of
-- cards Johnny OWNS) and not the buying_targets view (017), which keeps
-- reading `comps.price` and `buying_list.max_price` exactly as before.
--
-- Additive and idempotent: columns use ADD COLUMN IF NOT EXISTS, indexes use
-- CREATE UNIQUE INDEX IF NOT EXISTS, and the one CHECK is added inside a DO
-- block guarded by a pg_constraint lookup. Safe to run twice; the second run
-- changes nothing. Creates no table and writes no rows. Needs only 017.
--
-- Adds:
--   buying_list.notion_page_id       Notion Buy List page id; unique when set
--                                    (buying_list_notion_page_id_uniq), so a
--                                    Notion sync can find its row again
--   comps.max_buy_price              the max-buy (all-in) ceiling in effect
--                                    when the comp was observed ("Max then");
--                                    null or >= 0 (comps_max_buy_price_nonneg)
--   comps.source_url                 where the comp came from
--   comps_item_source_day_uniq       one comp per (item, source, day) for
--                                    source = 'pricecharting' only
--
-- Only 'pricecharting' (the import source) is one-per-item-per-day, so
-- re-running an import is idempotent: the API finds the day's row and updates
-- it by id instead of inserting a duplicate. Every other source ('manual',
-- 'ebay sold', '130point', ..., and a null source) stays append-only: several
-- same-day comps per item are allowed, as before (017's comment: observations,
-- never an overwritten value). That lets the comp-entry skill log several
-- same-day 'ebay sold' sales for one card. Decided by Johnny 2026-12-25.
--
-- Prod was read (read-only) before this was written: all 7 existing comps
-- rows are source = 'manual', so the partial unique index builds cleanly.
-- Re-check at apply time (docs/schema-migrations.md has the query).

-- ------------------------------------------------------------- buying_list
alter table buying_list add column if not exists notion_page_id text;

create unique index if not exists buying_list_notion_page_id_uniq
  on buying_list (notion_page_id) where notion_page_id is not null;

comment on column buying_list.notion_page_id is
  'Notion Buy List page id, for idempotent sync from Notion. Unique when set; null for rows that did not come from Notion.';

-- ------------------------------------------------------------------- comps
alter table comps add column if not exists max_buy_price numeric(10,2);
alter table comps add column if not exists source_url text;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.comps'::regclass
                    and conname = 'comps_max_buy_price_nonneg') then
    alter table comps add constraint comps_max_buy_price_nonneg
      check (max_buy_price is null or max_buy_price >= 0);
  end if;
end $$;

create unique index if not exists comps_item_source_day_uniq
  on comps (buying_list_id, source, observed_on)
  where source = 'pricecharting';

comment on column comps.max_buy_price is
  'Max buy (all-in) ceiling in effect when this comp was observed ("Max then"). History only: buying_targets still reads buying_list.max_price.';
comment on column comps.source_url is
  'Where the comp came from (e.g. the PriceCharting page). Null for manual entries.';

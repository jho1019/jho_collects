-- 032_comps_source_cardladder.sql — allow comps_history.source = 'cardladder'
-- and backfill the Card Ladder rows that were written as 'other'.
--
-- Nothing here touches `transactions`, so net_cash and every cash figure are
-- unchanged. Safe to run twice: the constraint swap is guarded by a
-- pg_constraint lookup (drop if present, add if absent), and the backfill's
-- predicates match 0 rows once it has run.
-- See docs/schema-migrations.md and docs/comps-history.md.
--
-- Depends on 031 (applied in prod as 031_comps_history, 20261128152523).
-- Independent of 026 (schema/026_profit_views.sql, still unapplied); this is
-- the next number after 031 and does not use any 026 object.
--
-- DO NOT APPLY without Johnny's go-ahead. Apply with apply_migration, name
-- 032_comps_source_cardladder, the file contents verbatim. One file, one
-- apply, one transaction: order matters, because the backfill UPDATE would
-- fail the old check if it ran before step 1.
--
-- Changes:
--   comps_history_source_check  — re-created with 'cardladder' added to the
--                                 existing list. Nothing removed.
--   comps_history ids 11–20     — source 'other' -> 'cardladder'. These are
--                                 the ten Card Ladder collection values read
--                                 2026-12-01 (cards 104–113), verified in
--                                 prod. No other column changes.
--   comment on comps_history.source — lists cardladder.
--
-- Side effect, intended: comps_history_sync_card (031) fires AFTER UPDATE OF
-- source and copies source = 'cardladder' onto cards.est_value_source for
-- cards 104–113 (unless a card is 'manual', which none of them is). The
-- trigger is not disabled. cards.est_value_source has no check constraint
-- and none is added.

-- ------------------------------------------------- 1. widen the source check
do $$
begin
  if exists (select 1 from pg_constraint
              where conrelid = 'public.comps_history'::regclass
                and conname = 'comps_history_source_check') then
    alter table comps_history drop constraint comps_history_source_check;
  end if;

  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.comps_history'::regclass
                    and conname = 'comps_history_source_check') then
    alter table comps_history add constraint comps_history_source_check
      check (source in ('pricecharting', 'ebay_sold', 'cdp', 'manual', 'other', 'cardladder'));
  end if;
end $$;

-- ------------------------------------------------------------- 2. backfill
-- Exactly the ten Card Ladder rows. All three predicates are required; a
-- second run updates 0 rows. Not every source = 'other' row is Card Ladder.
update comps_history
   set source = 'cardladder'
 where source = 'other'
   and id in (11, 12, 13, 14, 15, 16, 17, 18, 19, 20)
   and notes ilike '%card ladder%';

-- -------------------------------------------------------------- 3. comment
comment on column comps_history.source is
  'Where the value came from: pricecharting, ebay_sold, cdp (Card Dealer Pro), manual, other, cardladder (Card Ladder). Copied into cards.est_value_source.';

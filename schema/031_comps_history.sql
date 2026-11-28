-- 031_comps_history.sql — dated valuation snapshots for inventory cards.
--
-- Additive. Nothing here touches `transactions`, so net_cash and every cash
-- figure are unchanged. Safe to run twice: every step is guarded (IF NOT
-- EXISTS, a pg_constraint lookup, or drop-and-recreate of a trigger / policy,
-- create-or-replace of a function / view). Needs 027 (applied in prod) for
-- cards.est_value_source = 'cdp'; independent of 028, 029 and 030.
-- See docs/schema-migrations.md and docs/comps-history.md.
--
-- Numbering: 030 is schema/030_ebay_listing_actions.sql (PR #50, merged on
-- main, not applied yet). This is 031 and uses none of 030's objects, so the
-- two can land in either order.
--
-- NOT the `comps` table. `comps` (017) holds sold-price observations for
-- cards on the BUYING LIST (buying_list_id, price, observed_on). This table
-- holds valuations of cards Johnny OWNS (card_id). 017 is not altered.
--
-- Adds:
--   cards_id_user_uniq       — unique (id, user_id) on cards. Always true
--                              (id is the primary key); additive, changes no
--                              row. Target of the composite FK below, the
--                              same pattern as sealed_products / bulk_lots.
--   comps_history            — one valuation per card per source per Pacific
--                              day; owner-only RLS, TO authenticated
--   comps_history_sync_card  — AFTER trigger: copies the valuation onto
--                              cards.est_value / est_value_source /
--                              est_valued_on, UNLESS the card's source is
--                              'manual' (Johnny's own edit is never clobbered)
--   comps_latest view        — latest snapshot per (card, source) with the
--                              previous value and pct_change
--
-- Deliberately NOT changed: the `comps` table, tracked_inventory, the tax
-- views, and every cards column except the three est_* columns the trigger
-- writes.

-- ------------------------------------------------------------ cards (id, user_id)
-- Lets comps_history carry a composite FK, so a history row can never name
-- card 55 under the wrong owner. That matters here because the Supabase
-- connector writes as postgres and bypasses RLS.
do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.cards'::regclass
                    and conname = 'cards_id_user_uniq') then
    alter table cards add constraint cards_id_user_uniq unique (id, user_id);
  end if;
end $$;

-- ------------------------------------------------------------- comps_history
create table if not exists comps_history (
  id           bigint generated always as identity primary key,
  -- auth.uid() is NULL on the connector (no JWT). Writers outside the web
  -- app MUST supply user_id; the not null makes forgetting it an error.
  user_id      uuid not null default auth.uid() references auth.users (id),
  card_id      bigint not null,
  comp_value   numeric(12,2) not null check (comp_value >= 0),
  window_days  int not null check (window_days > 0),
  n_sales      int not null check (n_sales >= 0),
  confidence   text not null check (confidence in ('low', 'medium', 'high')),
  source       text not null
               check (source in ('pricecharting', 'ebay_sold', 'cdp', 'manual', 'other')),
  source_urls  text[],
  notes        text,
  computed_on  date not null default current_date,   -- database clock is Pacific (023)
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),

  -- One snapshot per card per source per Pacific day. Weekly writers upsert
  -- ON CONFLICT (card_id, source, computed_on) DO UPDATE.
  constraint comps_history_card_source_day_uniq unique (card_id, source, computed_on),
  -- The integrity rule: the row's owner is the card's owner.
  constraint comps_history_card_owner_fk foreign key (card_id, user_id)
    references cards (id, user_id) on delete cascade
);

comment on table comps_history is
  'Dated market valuations of OWNED cards, one row per card per source per Pacific day. Not the comps table (017), which holds buying-list observations. Inserting or updating a row copies the value onto cards.est_* unless the card''s est_value_source is manual (trigger comps_history_sync_card). Like est_value, never a cost: never rolls into COGS, purchases or ending inventory.';
comment on column comps_history.user_id is
  'Owner. Must equal the card''s user_id (composite FK). Defaults to auth.uid(), which is NULL on the Supabase connector — connector writers must supply it.';
comment on column comps_history.card_id is
  'The card valued. Deleting the card deletes its history (ON DELETE CASCADE).';
comment on column comps_history.comp_value is
  'Estimated market value in dollars. numeric(12,2), but a value that will not fit cards.est_value (numeric(10,2), under 100,000,000) is rejected by the trigger, never truncated.';
comment on column comps_history.window_days is
  'How many days of sales the value was computed over (e.g. 30 or 90).';
comment on column comps_history.n_sales is
  'How many sales went into the value. 0 is allowed (a guide price with no sales behind it).';
comment on column comps_history.confidence is
  'Writer''s judgement of the value: low, medium or high.';
comment on column comps_history.source is
  'Where the value came from: pricecharting, ebay_sold, cdp (Card Dealer Pro), manual, other. Copied into cards.est_value_source.';
comment on column comps_history.source_urls is
  'Links backing the value (sold listings, guide page). Optional.';
comment on column comps_history.computed_on is
  'The Pacific day the value is FOR. Part of the unique key. Defaults to current_date, which is Pacific because the database timezone is America/Los_Angeles (023).';
comment on column comps_history.updated_at is
  'Last time the row changed. Equals created_at until a same-day upsert refreshes it.';

create index if not exists comps_history_card_day
  on comps_history (card_id, computed_on desc);

-- updated_at maintenance, named for this table like sealed_products'.
create or replace function comps_history_set_updated_at()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists comps_history_set_updated_at on comps_history;
create trigger comps_history_set_updated_at
  before update on comps_history
  for each row execute function comps_history_set_updated_at();

-- ---------------------------------------------------------- copy onto cards
-- The database, not the writer, keeps manual values safe: Bowser (connector,
-- bypasses RLS), a weekly routine and any later sold-comps job all go through
-- this. Same class of invariant as cards_pc_guard.
--
-- - Card's est_value_source is 'manual': the card is not touched. The history
--   row still lands.
-- - Otherwise: est_value / est_value_source / est_valued_on := this row.
--   Last write wins, including across sources on the same day and a backfill
--   of an older computed_on.
-- - A value too big for cards.est_value raises 22003 and the whole statement
--   (history row included) rolls back. Never truncated.
-- - DELETE of a history row is not handled: the card keeps its value.
-- - restore.py sets comps_history.sync_cards = 'off' for its transaction so a
--   disaster restore puts back cards.est_* exactly as backed up instead of
--   replaying history over them. Nothing else should set it.
create or replace function comps_history_sync_card()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if coalesce(current_setting('comps_history.sync_cards', true), '') = 'off' then
    return null;
  end if;

  if new.comp_value >= 100000000 then
    raise exception using
      errcode = 'numeric_value_out_of_range',
      message = format('comp_value %s for card %s does not fit cards.est_value (numeric(10,2), max 99999999.99)',
                       new.comp_value, new.card_id),
      hint    = 'Check the value; nothing was written.';
  end if;

  update cards
     set est_value        = new.comp_value,
         est_value_source = new.source,
         est_valued_on    = new.computed_on
   where id = new.card_id
     and user_id = new.user_id
     and est_value_source is distinct from 'manual';

  return null;
end;
$$;

comment on function comps_history_sync_card() is
  'AFTER INSERT OR UPDATE on comps_history: copies comp_value / source / computed_on onto cards.est_value / est_value_source / est_valued_on unless the card''s est_value_source is manual. Last write wins otherwise. Rejects values over numeric(10,2) (22003). Never fires on delete.';

drop trigger if exists comps_history_sync_card on comps_history;
create trigger comps_history_sync_card
  after insert or update of comp_value, source, computed_on, card_id on comps_history
  for each row execute function comps_history_sync_card();

-- ---------------------------------------------------------------------- RLS
-- Owner only, TO authenticated, as 028 / 029. This protects the signed-in web
-- app. The connector runs as postgres (bypassrls) and is NOT restricted by it.
alter table comps_history enable row level security;

drop policy if exists own_comps_history on comps_history;
create policy own_comps_history on comps_history
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all      on table comps_history from anon;
revoke truncate on table comps_history from authenticated;
grant select, insert, update, delete on table comps_history to authenticated;

-- -------------------------------------------------------------- comps_latest
-- One row per (card_id, source): the newest snapshot, the one before it, and
-- the percent move. pct_change is null with no previous snapshot or a
-- previous value of 0. A 15% mover is `where abs(pct_change) >= 15`.
--
-- No `where user_id = auth.uid()`: on the connector auth.uid() is null and
-- the view would be empty. security_invoker + the table's RLS already limit
-- app users to their own rows; connector readers filter user_id themselves.
create or replace view comps_latest with (security_invoker = on) as
select s.id,
       s.user_id,
       s.card_id,
       s.source,
       s.computed_on,
       s.comp_value,
       s.prev_computed_on,
       s.prev_value,
       case when s.prev_value is null or s.prev_value = 0 then null
            else round((s.comp_value - s.prev_value) / s.prev_value * 100, 2)
       end as pct_change,
       s.window_days,
       s.n_sales,
       s.confidence,
       s.source_urls,
       s.notes,
       s.created_at,
       s.updated_at
from (
  select h.*,
         lag(h.comp_value)  over w as prev_value,
         lag(h.computed_on) over w as prev_computed_on,
         row_number() over (partition by h.card_id, h.source
                            order by h.computed_on desc, h.id desc) as rn
  from comps_history h
  window w as (partition by h.card_id, h.source order by h.computed_on, h.id)
) s
where s.rn = 1;

comment on view comps_latest is
  'Latest comps_history row per (card_id, source) with prev_value (the snapshot before it) and pct_change, rounded to 2 places; null with no previous snapshot or prev_value = 0. Sources are independent. security_invoker: app users see their own rows; the connector (postgres) sees all and must filter user_id.';

revoke all    on table comps_latest from anon;
grant  select on table comps_latest to authenticated;

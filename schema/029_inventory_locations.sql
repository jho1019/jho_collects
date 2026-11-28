-- 029_inventory_locations.sql — the pick-list of physical spots.
--
-- Additive. Nothing here touches `transactions` or `cards`, so net_cash, every
-- cash figure and every card row are unchanged. Safe to run twice: every step
-- is guarded (IF NOT EXISTS, drop-and-recreate of a policy, ON CONFLICT DO
-- NOTHING on the seed). Needs 027 (already applied in prod); independent of
-- 028. See docs/schema-migrations.md.
--
-- Numbering: 028 is sealed products (PR #47, on main). This is 029; the two
-- do not collide.
--
-- New table (owner-only RLS, TO authenticated):
--   inventory_locations — one row per named spot (box / binder / case), the
--                         options of the card editor's Location select
--
-- Deliberately NOT changed: cards.location (027) stays free text with no
-- foreign key. This table is a list of names to pick from, not a reference
-- the card rows depend on; renaming or retiring a spot is out of scope here
-- and must never rewrite a card.

-- ------------------------------------------------------- inventory_locations
create table if not exists inventory_locations (
  id          bigint generated always as identity primary key,
  user_id     uuid not null default auth.uid() references auth.users (id),
  name        text not null
              check (btrim(name) <> '' and length(name) <= 60),
  created_at  timestamptz not null default now()
);

comment on table inventory_locations is
  'Named physical spots (box, binder, case) offered by the card editor. A list to pick from only: cards.location stays free text and does not reference this table.';
comment on column inventory_locations.name is
  'Spot name as the owner typed it (trimmed, inner whitespace collapsed by the app). 1-60 characters. Unique per owner ignoring case.';

-- One spelling per spot per owner: "Binder A" and "binder a" are the same
-- place. The writer dedupes first; this makes it impossible to get wrong.
create unique index if not exists inventory_locations_name_uniq
  on inventory_locations (user_id, lower(name));

-- ---------------------------------------------------------------------- seed
-- Every spot already in use, so the pick-list is complete on day one. Names
-- are trimmed with inner whitespace collapsed (the app's own cleaning). One
-- row per (owner, lower(name)); the first spelling alphabetically wins a case
-- tie. Empty / whitespace-only and over-60 locations are skipped (the card
-- keeps its text either way). ON CONFLICT DO NOTHING on the unique index
-- makes a second run (or a spot added in between) a no-op.
insert into inventory_locations (user_id, name)
select distinct on (user_id, lower(name)) user_id, name
from (
  select user_id, regexp_replace(btrim(location), '\s+', ' ', 'g') as name from cards
   where location is not null and btrim(location) <> ''
  union
  select user_id, regexp_replace(btrim(location), '\s+', ' ', 'g') as name from bulk_lots
   where location is not null and btrim(location) <> ''
) spots
where length(name) <= 60
order by user_id, lower(name), name
on conflict (user_id, lower(name)) do nothing;

-- ---------------------------------------------------------------------- RLS
-- Owner only, TO authenticated, as 027's bulk_lots. anon gets nothing at all;
-- authenticated keeps row-level DML gated by the policy, but not TRUNCATE
-- (which RLS does not check).
alter table inventory_locations enable row level security;

drop policy if exists own_inventory_locations on inventory_locations;
create policy own_inventory_locations on inventory_locations
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all      on table inventory_locations from anon;
revoke truncate on table inventory_locations from authenticated;
grant select, insert, update, delete on table inventory_locations to authenticated;

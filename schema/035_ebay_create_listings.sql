-- 035_ebay_create_listings.sql — card -> new eBay listing (create + publish)
-- on the 030 action queue.
--
-- NOT the ledger: nothing here is a cash event or writes `transactions`.
-- Additive and idempotent: every constraint swap is guarded by a check of the
-- current definition, tables/columns use IF NOT EXISTS, functions are CREATE OR
-- REPLACE and triggers drop-and-recreate. Needs 024 (listing_events) and 030
-- (listing_actions). Does not need 033 (card photos are read by the app).
--
-- Flow (docs/ebay-listings-tool.md, "Creating listings from cards"):
--   create  proposed -> approved by Johnny -> executor uploads photos, PUTs the
--           inventory item, creates the offer and STOPS (offer UNPUBLISHED).
--   publish a SEPARATE listing_actions row for the same card, with its own
--           approval (approved_by johnny + approval_ref). The create path never
--           publishes.
--
-- Changes:
--   listing_actions.action           allows 'publish'
--   listing_actions_target_check     publish, like create, targets a card
--   listing_actions_create_price_check  create needs params.price (> 0, 2 dp)
--   listing_actions_publish_pc_guard trigger: pc cards cannot be published
--                                    (030's PC guard covers create/relist/reprice)
--   listing_events.action            allows 'create' and 'publish'; adds
--                                    action_id and card_id
--   ebay_listing_images              Media API uploads per (card, side, photo
--                                    hash), so a retried create reuses them

-- ========================================================== listing_actions
do $$
declare
  v_def text;
begin
  -- action: add 'publish'
  select pg_get_constraintdef(oid) into v_def from pg_constraint
   where conrelid = 'public.listing_actions'::regclass and conname = 'listing_actions_action_check';
  if v_def is null or v_def not like '%publish%' then
    alter table listing_actions drop constraint if exists listing_actions_action_check;
    alter table listing_actions add constraint listing_actions_action_check
      check (action in ('end', 'reprice', 'relist', 'create', 'publish'));
  end if;

  -- target: publish targets a card, like create
  select pg_get_constraintdef(oid) into v_def from pg_constraint
   where conrelid = 'public.listing_actions'::regclass and conname = 'listing_actions_target_check';
  if v_def is null or v_def not like '%publish%' then
    alter table listing_actions drop constraint if exists listing_actions_target_check;
    alter table listing_actions add constraint listing_actions_target_check
      check (case when action in ('create', 'publish') then sku is not null or card_id is not null
                  else listing_id is not null or offer_id is not null or sku is not null end);
  end if;

  -- create carries the approved price. CASE, not AND (see 030's reprice check).
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.listing_actions'::regclass and conname = 'listing_actions_create_price_check') then
    alter table listing_actions add constraint listing_actions_create_price_check
      check (case when action <> 'create' then true
                  when params -> 'price' is null then false
                  when jsonb_typeof(params -> 'price') not in ('string', 'number') then false
                  when (params ->> 'price') !~ '^[0-9]{1,8}(\.[0-9]{1,2})?$' then false
                  else (params ->> 'price')::numeric > 0 end)
      not valid;
    -- NOT VALID then VALIDATE: same result, and an existing bad row (there
    -- should be none: create was never proposable before) fails loudly here.
    alter table listing_actions validate constraint listing_actions_create_price_check;
  end if;
end $$;

comment on column listing_actions.params is
  'Action parameters. reprice: {"new_price": "12.50"} (> 0, at most 2 decimals). end: {"ending_reason": "NotAvailable"} (Trading EndingReason; default NotAvailable). create: {"price": "12.50", "card_condition"?: "..."} — the only price the listing is created at. publish: {}. Immutable after insert.';

-- PC guard for publish. 030's listing_actions_pc_guard covers create / relist /
-- reprice; rather than rewrite it (and the state guard), this separate trigger
-- refuses a pc card's publish on INSERT and again on the move to approved.
create or replace function listing_actions_publish_pc_guard()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v record;
begin
  if new.action <> 'publish' then
    return new;
  end if;
  if tg_op = 'UPDATE' and not (new.status = 'approved' and old.status is distinct from 'approved') then
    return new;
  end if;
  select * into v from listing_action_pc_card(new.user_id, new.environment, new.card_id,
                                              new.sku, new.listing_id, new.offer_id);
  if found and v.category = 'pc' then
    raise exception using
      errcode = 'check_violation',
      message = format('card %s is personal collection (category pc): it cannot be the target of publish', v.card_id);
  end if;
  return new;
end;
$$;

drop trigger if exists listing_actions_publish_pc_guard on listing_actions;
create trigger listing_actions_publish_pc_guard
  before insert or update on listing_actions
  for each row execute function listing_actions_publish_pc_guard();

revoke execute on function listing_actions_publish_pc_guard() from public, anon, authenticated;

-- =========================================================== listing_events
alter table listing_events add column if not exists action_id bigint references listing_actions (id) on delete restrict;
alter table listing_events add column if not exists card_id   bigint references cards (id) on delete set null;

do $$
declare
  v_def text;
begin
  select pg_get_constraintdef(oid) into v_def from pg_constraint
   where conrelid = 'public.listing_events'::regclass and conname = 'listing_events_action_check';
  if v_def is null or v_def not like '%publish%' then
    alter table listing_events drop constraint if exists listing_events_action_check;
    alter table listing_events add constraint listing_events_action_check
      check (action in ('end', 'create', 'publish'));
  end if;
end $$;

create index if not exists listing_events_action_id on listing_events (action_id) where action_id is not null;

comment on column listing_events.action_id is
  'The listing_actions row that caused this event (create / publish executor). Null for direct route calls (end).';
comment on column listing_events.card_id is
  'The card listed / published, when known.';

-- ====================================================== ebay_listing_images
-- One row per photo uploaded to eBay Picture Services through the Media API
-- (createImageFromFile). Keyed by the stored photo's sha256, so a retried or
-- re-proposed create reuses the upload instead of sending the bytes again, and
-- a replaced photo (new hash) is uploaded fresh. Written by the create
-- executor (service role) only.
create table if not exists ebay_listing_images (
  id           bigint generated always as identity primary key,
  environment  text not null check (environment in ('production', 'sandbox')),
  card_id      bigint not null references cards (id) on delete cascade,
  side         text not null check (side in ('front', 'back')),
  sha256       text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  image_url    text not null check (image_url ~ '^https://'),
  expires_at   timestamptz,
  action_id    bigint references listing_actions (id) on delete restrict,
  created_at   timestamptz not null default now(),
  constraint ebay_listing_images_uniq unique (environment, card_id, side, sha256)
);

comment on table ebay_listing_images is
  'eBay Picture Services URLs from Media API createImageFromFile, per (environment, card, side, photo sha256). Lets a retried create reuse uploads. Executor (service role) only.';

alter table ebay_listing_images enable row level security;
revoke all on table ebay_listing_images from public, anon, authenticated;
grant  select, insert, update on table ebay_listing_images to service_role;

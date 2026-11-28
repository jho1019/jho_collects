-- 030_ebay_listing_actions.sql — the eBay listings tool, phase 1: the action
-- queue (propose -> approve -> execute) and a richer listing mirror.
--
-- NOT the ledger. Nothing here is a cash event and nothing here writes
-- `transactions`. No code in phase 1 sends anything to eBay from this queue:
-- rows can be proposed, approved, rejected and cancelled, but there is no
-- executor yet (phase 2). See docs/ebay-listings-tool.md.
--
-- Additive. Safe to run twice: every step is guarded (IF NOT EXISTS, a
-- pg_constraint / pg_class lookup, CREATE OR REPLACE, or drop-and-recreate of
-- a trigger / policy / view). Needs 024 (ebay_listings) and 027 (cards
-- category / PC guard). Does NOT depend on 029 (inventory_locations, merged on
-- main, not applied yet) and does not need 026 or 028.
--
-- Who does what (docs/ebay-listings-tool.md, "Approval flow"):
--   Bowser Jr. (strategist agent) PROPOSES rows (status 'proposed'), through
--     POST /api/ebay/actions or a direct INSERT via the Supabase connector.
--   Johnny APPROVES in Bowser Jr.'s chat. There is no approval UI. Bowser Jr.
--     then records the approval with a plain UPDATE through the connector:
--     status = 'approved', approved_by = 'johnny', approval_ref = a reference
--     to Johnny's approving message.
--   The executor (server code, service role, phase 2) is the ONLY writer of
--     executing / succeeded / failed / blocked-after-claim and the result
--     columns, through listing_action_claim() / listing_action_finish().
--
-- What the database can and cannot prove: it cannot prove Johnny approved
-- anything. The controls are (1) approval_ref, required and immutable, which
-- points at his message, (2) the append-only listing_action_events log, and
-- (3) a constrained status machine with immutable payload columns, so an
-- approval can never be re-pointed at a different target or price. These are
-- guards against mistakes and casual misuse by agents, NOT a hard security
-- boundary: anyone with raw SQL as a privileged role can call the executor
-- functions, set the executor flag, or disable triggers.
--
-- Adds:
--   ebay_listings: source, quantity_available, listed_at, watch_count,
--                  last_seen_at, url, currency; sku nullable (legacy
--                  listings can lack one); unique (environment, listing_id)
--   listing_actions          — the queue, one row per proposed action
--   listing_action_events    — append-only audit log of every status change
--   listing_action_batches   — per-batch rollup view (what Bowser Jr. shows)
--   listing_action_pc_card() — resolve an action's card (PC guard + preview)
--   listing_action_claim() / listing_action_finish() — executor-only
--                              transitions, service_role only

-- ============================================================ ebay_listings
-- The read-only listing sync (web/lib/ebay-api/listing-sync/) mirrors every
-- active listing here, including the legacy ones Card Dealer Pro / Seller Hub
-- created (Trading API only, item id but often no Custom label). Status keeps
-- its 024 meaning (unpublished / published / ended).
alter table ebay_listings add column if not exists source             text;
alter table ebay_listings add column if not exists quantity_available int;
alter table ebay_listings add column if not exists listed_at          timestamptz;
alter table ebay_listings add column if not exists watch_count        int;
alter table ebay_listings add column if not exists last_seen_at       timestamptz;
alter table ebay_listings add column if not exists url                text;
alter table ebay_listings add column if not exists currency           text;

-- Legacy listings can lack a SKU. The 024 unique (environment, sku)
-- constraint stays: NULLs are distinct, so any number of SKU-less rows fit,
-- and the CDP import's upsert onConflict(environment, sku) keeps working
-- (it always sends a SKU).
alter table ebay_listings alter column sku drop not null;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.ebay_listings'::regclass and conname = 'ebay_listings_source_check') then
    alter table ebay_listings add constraint ebay_listings_source_check
      check (source is null or source in ('inventory', 'trading', 'both'));
  end if;
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.ebay_listings'::regclass and conname = 'ebay_listings_counts_check') then
    alter table ebay_listings add constraint ebay_listings_counts_check
      check ((quantity_available is null or quantity_available >= 0)
         and (watch_count is null or watch_count >= 0));
  end if;
  -- One mirror row per eBay listing. A full UNIQUE constraint rather than a
  -- partial index WHERE listing_id IS NOT NULL: the semantics are the same
  -- (NULLs are distinct, so unpublished rows without a listing id still fit),
  -- but PostgREST's on_conflict cannot target a partial index, and the
  -- listing sync upserts on (environment, listing_id).
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.ebay_listings'::regclass and conname = 'ebay_listings_listing_uniq') then
    alter table ebay_listings add constraint ebay_listings_listing_uniq unique (environment, listing_id);
  end if;
end $$;

comment on column ebay_listings.sku is
  'eBay Custom label. Nullable since 030: legacy (Card Dealer Pro / Seller Hub) listings may have none. Unique per environment when set.';
comment on column ebay_listings.source is
  'Which API returned the listing on the last sync: inventory (Inventory API only), trading (Trading GetMyeBaySelling only, i.e. legacy) or both.';
comment on column ebay_listings.watch_count is
  'Watchers, from Trading GetMyeBaySelling IncludeWatchCount. Null = not reported.';
comment on column ebay_listings.last_seen_at is
  'When the listing sync last saw this listing active on eBay.';
comment on column ebay_listings.price is
  'Last price seen on eBay (listing sync) or set through this service. Asking price: never income, never a cost.';

-- ========================================================== listing_actions
create table if not exists listing_actions (
  id            bigint generated always as identity primary key,
  user_id       uuid not null default auth.uid() references auth.users (id),
  environment   text not null check (environment in ('production', 'sandbox')),
  action        text not null check (action in ('end', 'reprice', 'relist', 'create')),

  -- Target. At least one of listing_id / offer_id / sku (create: sku or card).
  listing_id    text,
  offer_id      text,
  sku           text,
  card_id       bigint references cards (id) on delete set null,

  params        jsonb not null default '{}'::jsonb,
  reason        text not null,
  proposed_by   text not null,
  batch_id      uuid not null,

  status        text not null default 'proposed',
  preview       jsonb,

  approved_by   text,
  approval_ref  text,
  approved_at   timestamptz,
  decided_note  text,
  decided_at    timestamptz,

  executed_at   timestamptz,
  attempts      int not null default 0,
  http_status   int,
  result        jsonb,
  error         text,

  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Constraints added by name, guarded, so a second run is a no-op and the
-- names are fixed for error messages and tests.
do $$
declare
  c record;
begin
  for c in
    select * from (values
      ('listing_actions_status_check',
       $c$check (status in ('proposed', 'approved', 'rejected', 'cancelled',
                            'executing', 'succeeded', 'failed', 'blocked'))$c$),
      ('listing_actions_target_check',
       $c$check (case when action = 'create' then sku is not null or card_id is not null
                      else listing_id is not null or offer_id is not null or sku is not null end)$c$),
      ('listing_actions_target_format_check',
       $c$check ((listing_id is null or listing_id ~ '^[0-9]{1,20}$')
             and (offer_id   is null or offer_id   ~ '^[0-9]{1,20}$')
             and (sku        is null or (length(sku) between 1 and 50 and sku !~ '[[:space:]/?#%\\]')))$c$),
      ('listing_actions_params_check',
       $c$check (jsonb_typeof(params) = 'object' and pg_column_size(params) <= 4096)$c$),
      -- CASE, not AND: Postgres does not promise AND evaluation order, and the
      -- cast must only run on a string the regex has already accepted.
      ('listing_actions_reprice_price_check',
       $c$check (case when action <> 'reprice' then true
                      when params -> 'new_price' is null then false
                      when jsonb_typeof(params -> 'new_price') not in ('string', 'number') then false
                      when (params ->> 'new_price') !~ '^[0-9]{1,8}(\.[0-9]{1,2})?$' then false
                      else (params ->> 'new_price')::numeric > 0 end)$c$),
      ('listing_actions_reason_check',
       $c$check (length(btrim(reason)) between 1 and 500)$c$),
      ('listing_actions_proposed_by_check',
       $c$check (length(btrim(proposed_by)) between 1 and 64)$c$),
      ('listing_actions_approved_by_check',
       $c$check (approved_by is null or approved_by = 'johnny')$c$),
      ('listing_actions_approval_ref_check',
       $c$check (approval_ref is null or length(btrim(approval_ref)) between 1 and 500)$c$),
      -- "approval_ref NOT NULL on approved rows": every state at or past
      -- approval carries who approved, the reference, and when.
      ('listing_actions_approved_rows_check',
       $c$check (status not in ('approved', 'executing', 'succeeded', 'failed', 'blocked')
             or (approved_by is not null and approval_ref is not null and approved_at is not null))$c$),
      ('listing_actions_rejected_note_check',
       $c$check (status <> 'rejected' or length(btrim(coalesce(decided_note, ''))) > 0)$c$),
      ('listing_actions_decided_note_check',
       $c$check (decided_note is null or length(decided_note) <= 500)$c$),
      ('listing_actions_attempts_check',
       $c$check (attempts >= 0)$c$),
      ('listing_actions_result_size_check',
       $c$check (result is null or pg_column_size(result) <= 65536)$c$),
      ('listing_actions_preview_size_check',
       $c$check (preview is null or pg_column_size(preview) <= 16384)$c$)
    ) as t(name, def)
  loop
    if not exists (select 1 from pg_constraint
                    where conrelid = 'public.listing_actions'::regclass and conname = c.name) then
      execute format('alter table listing_actions add constraint %I %s', c.name, c.def);
    end if;
  end loop;
end $$;

comment on table listing_actions is
  'eBay listings tool action queue. Agents propose (status proposed); Johnny approves in Bowser Jr.''s chat and Bowser Jr. records it (approved_by = johnny, approval_ref); only the executor (phase 2, service role) moves rows to executing / succeeded / failed. Payload columns are immutable after insert. Never deleted. See docs/ebay-listings-tool.md.';
comment on column listing_actions.params is
  'Action parameters. reprice: {"new_price": "12.50"} (> 0, at most 2 decimals). end: {"ending_reason": "NotAvailable"} (Trading EndingReason; default NotAvailable). Immutable after insert.';
comment on column listing_actions.preview is
  'What the executor would do, computed at propose time WITHOUT calling eBay: mirrored listing, card match (card_id / sku / listing_link / none), pc flag, which eBay call. Immutable. Null for rows inserted directly through the connector.';
comment on column listing_actions.approved_by is
  'Who approved. The only accepted value is the literal ''johnny''. Set together with status = approved; immutable once set.';
comment on column listing_actions.approval_ref is
  'Reference to Johnny''s approving message in Bowser Jr.''s chat (e.g. a message id or link). Required to approve; immutable once set. The database cannot verify it; the audit log records who wrote it.';
comment on column listing_actions.result is
  'Sanitized eBay request/response from the executor (never tokens); per-item results for batched Trading EndItems. Executor only.';
comment on column listing_actions.attempts is
  'Times the executor claimed this row. A failed action is never auto-retried: a human re-proposes.';

-- At most one OPEN action per (environment, action, target). The target key
-- is the first non-null of listing_id, offer_id, sku (then card, for create).
-- The propose route fills listing_id from the mirror when it can, so the same
-- listing named by sku and by item id still dedupes.
create unique index if not exists listing_actions_open_uniq
  on listing_actions (environment, action,
                      coalesce(listing_id, offer_id, sku, 'card:' || card_id::text))
  where status in ('proposed', 'approved', 'executing');

create index if not exists listing_actions_queue
  on listing_actions (environment, status, created_at, id);
create index if not exists listing_actions_batch
  on listing_actions (batch_id, id);
create index if not exists listing_actions_listing
  on listing_actions (environment, listing_id) where listing_id is not null;
create index if not exists listing_actions_card
  on listing_actions (card_id) where card_id is not null;

-- ------------------------------------------------------- card resolution
-- Which card an action targets, and its category. First hit wins:
--   card_id (must belong to the action's owner)
--   cards.sku = action sku, same owner
--   ebay_listings link (listing_id, then offer_id) -> card, same owner
-- Shared by the PC guard and (through the same rules in TypeScript) the
-- propose preview. Returns no row when nothing resolves: bulk-box cards have
-- no card row by design.
create or replace function listing_action_pc_card(
  p_user_id uuid, p_environment text, p_card_id bigint,
  p_sku text, p_listing_id text, p_offer_id text
)
returns table (card_id bigint, category card_category, matched_via text)
language plpgsql
stable
security invoker
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
begin
  if p_card_id is not null then
    select c.user_id into v_owner from cards c where c.id = p_card_id;
    if found and v_owner <> p_user_id then
      raise exception using
        errcode = 'check_violation',
        message = format('card %s does not belong to the action''s owner', p_card_id);
    end if;
    return query select c.id, c.category, 'card_id'::text from cards c where c.id = p_card_id;
    if found then return; end if;
  end if;

  if p_sku is not null then
    return query select c.id, c.category, 'sku'::text
                   from cards c where c.user_id = p_user_id and c.sku = p_sku;
    if found then return; end if;
  end if;

  if p_listing_id is not null then
    return query select c.id, c.category, 'listing_link'::text
                   from ebay_listings l join cards c on c.id = l.card_id
                  where l.environment = p_environment and l.listing_id = p_listing_id
                    and c.user_id = p_user_id
                  limit 1;
    if found then return; end if;
  end if;

  if p_offer_id is not null then
    return query select c.id, c.category, 'listing_link'::text
                   from ebay_listings l join cards c on c.id = l.card_id
                  where l.environment = p_environment and l.offer_id = p_offer_id
                    and c.user_id = p_user_id
                  limit 1;
  end if;
end;
$$;

comment on function listing_action_pc_card(uuid, text, bigint, text, text, text) is
  'Resolve the card a listing action targets: card_id, else cards.sku (same owner), else the ebay_listings link. No row = untracked (e.g. bulk-box cards).';

-- ------------------------------------------------------------- PC guard
-- A personal-collection card is never listed (027). So it can never be the
-- target of create / relist / reprice. ENDING a pc card's listing is allowed
-- on purpose: taking a pc card off eBay protects it (docs/DECISIONS.md, open
-- for Johnny to confirm). An action whose card cannot be resolved is allowed
-- (bulk-box cards are untracked); the preview flags it card_match = 'none'.
-- Payload columns are immutable after insert (state guard below), so the
-- check at INSERT is what matters; on UPDATE it re-runs only if a target
-- column really changed to a value (the FK's ON DELETE SET NULL of card_id
-- does not re-run it). The state guard re-checks on approval, and the
-- executor re-checks at run time (phase 2).
create or replace function listing_actions_pc_guard()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v record;
begin
  if new.action not in ('create', 'relist', 'reprice') then
    return new;
  end if;
  if tg_op = 'UPDATE'
     and new.action is not distinct from old.action
     and new.sku is not distinct from old.sku
     and new.listing_id is not distinct from old.listing_id
     and (new.card_id is not distinct from old.card_id or new.card_id is null) then
    return new;
  end if;
  select * into v from listing_action_pc_card(new.user_id, new.environment, new.card_id,
                                              new.sku, new.listing_id, new.offer_id);
  if found and v.category = 'pc' then
    raise exception using
      errcode = 'check_violation',
      message = format('card %s is personal collection (category pc): it cannot be the target of %s',
                       v.card_id, new.action),
      hint    = 'Ending a pc card''s listing is allowed; create / relist / reprice is not. Change the card''s category from pc first.';
  end if;
  return new;
end;
$$;

drop trigger if exists listing_actions_pc_guard on listing_actions;
create trigger listing_actions_pc_guard
  before insert or update of card_id, sku, listing_id, action on listing_actions
  for each row execute function listing_actions_pc_guard();

-- ------------------------------------------------------- status machine
--   proposed  -> approved | rejected | cancelled
--   approved  -> executing (executor) | cancelled | blocked
--   executing -> succeeded | failed | blocked      (executor only)
--   rejected, cancelled, succeeded, failed, blocked: terminal, never change.
--
-- The executor flag is the transaction-local setting listing_actions.executor
-- = 'on', set only inside listing_action_claim() / listing_action_finish().
-- A plain UPDATE (e.g. through the connector) cannot reach executing /
-- succeeded / failed or touch the result columns. Anyone with raw SQL could
-- set the flag themselves: this guards against mistakes, not an adversary.
create or replace function listing_actions_state_guard()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_exec boolean := coalesce(current_setting('listing_actions.executor', true), '') = 'on';
  v_pc   record;
begin
  -- Who is writing, for the audit log: the AFTER trigger that writes it is
  -- SECURITY DEFINER, where current_user is the function owner.
  perform set_config('listing_actions.actor_role', current_user::text, true);

  -- ---------------------------------------------------------------- INSERT
  if tg_op = 'INSERT' then
    if new.status is distinct from 'proposed' then
      raise exception using errcode = 'check_violation',
        message = format('listing_actions: a new action must be inserted as proposed, not %s', new.status);
    end if;
    if new.approved_by is not null or new.approval_ref is not null or new.approved_at is not null
       or new.decided_note is not null or new.decided_at is not null
       or new.executed_at is not null or new.result is not null or new.error is not null
       or new.http_status is not null or coalesce(new.attempts, 0) <> 0 then
      raise exception using errcode = 'check_violation',
        message = 'listing_actions: approval and execution columns must be empty on insert';
    end if;
    -- Any action, not only the PC-guarded ones: a card_id must be the owner's.
    if new.card_id is not null
       and exists (select 1 from cards c where c.id = new.card_id and c.user_id <> new.user_id) then
      raise exception using errcode = 'check_violation',
        message = format('card %s does not belong to the action''s owner', new.card_id);
    end if;
    new.created_at := now();
    new.updated_at := now();
    return new;
  end if;

  -- ---------------------------------------------------------------- UPDATE
  -- The one change allowed in any state: the card FK's ON DELETE SET NULL.
  if new.card_id is distinct from old.card_id and new.card_id is not null then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: card_id cannot change after insert', old.id);
  end if;

  if new.action is distinct from old.action or new.listing_id is distinct from old.listing_id
     or new.offer_id is distinct from old.offer_id or new.sku is distinct from old.sku
     or new.params is distinct from old.params or new.reason is distinct from old.reason
     or new.batch_id is distinct from old.batch_id or new.user_id is distinct from old.user_id
     or new.environment is distinct from old.environment or new.proposed_by is distinct from old.proposed_by
     or new.preview is distinct from old.preview or new.created_at is distinct from old.created_at then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: the proposed action (action, target, params, reason, batch, owner, environment, proposer, preview) is immutable after insert; cancel it and propose a new one', old.id);
  end if;

  if old.status in ('rejected', 'cancelled', 'succeeded', 'failed', 'blocked') then
    if new.status is distinct from old.status or new.approved_by is distinct from old.approved_by
       or new.approval_ref is distinct from old.approval_ref or new.approved_at is distinct from old.approved_at
       or new.decided_note is distinct from old.decided_note or new.decided_at is distinct from old.decided_at
       or new.executed_at is distinct from old.executed_at or new.attempts is distinct from old.attempts
       or new.http_status is distinct from old.http_status or new.result is distinct from old.result
       or new.error is distinct from old.error then
      raise exception using errcode = 'check_violation',
        message = format('listing_actions %s is %s, which is terminal: it never changes', old.id, old.status);
    end if;
    new.updated_at := old.updated_at;
    return new;
  end if;

  -- Approval columns: set once, only on the move into approved.
  if old.approved_by is not null and new.approved_by is distinct from old.approved_by
     or old.approval_ref is not null and new.approval_ref is distinct from old.approval_ref
     or old.approved_at is not null and new.approved_at is distinct from old.approved_at then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: approved_by, approval_ref and approved_at are immutable once set', old.id);
  end if;
  if (new.approved_by is distinct from old.approved_by or new.approval_ref is distinct from old.approval_ref
      or new.approved_at is distinct from old.approved_at)
     and not (old.status = 'proposed' and new.status = 'approved') then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: approval columns can only be set when moving proposed -> approved', old.id);
  end if;

  -- Execution columns: executor only.
  if (new.executed_at is distinct from old.executed_at or new.attempts is distinct from old.attempts
      or new.http_status is distinct from old.http_status or new.result is distinct from old.result
      or new.error is distinct from old.error) and not v_exec then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: executed_at, attempts, http_status, result and error are written only by the executor (listing_action_claim / listing_action_finish)', old.id);
  end if;

  -- Notes are written with a decision, not afterwards.
  if new.decided_note is distinct from old.decided_note and new.status is not distinct from old.status then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: decided_note can only be written together with a status change', old.id);
  end if;
  if new.decided_at is distinct from old.decided_at then
    raise exception using errcode = 'check_violation',
      message = format('listing_actions %s: decided_at is set by the database', old.id);
  end if;

  if new.status is distinct from old.status then
    if not (
         (old.status = 'proposed'  and new.status in ('approved', 'rejected', 'cancelled'))
      or (old.status = 'approved'  and new.status in ('executing', 'cancelled', 'blocked'))
      or (old.status = 'executing' and new.status in ('succeeded', 'failed', 'blocked'))
    ) then
      raise exception using errcode = 'check_violation',
        message = format('listing_actions %s: illegal status change %s -> %s', old.id, old.status, new.status);
    end if;

    if new.status in ('executing', 'succeeded', 'failed') or old.status = 'executing' then
      if not v_exec then
        raise exception using errcode = 'check_violation',
          message = format('listing_actions %s: %s -> %s is the executor''s transition (listing_action_claim / listing_action_finish), not a plain UPDATE',
                           old.id, old.status, new.status);
      end if;
    end if;

    if new.status = 'approved' then
      if new.approved_by is distinct from 'johnny' then
        raise exception using errcode = 'check_violation',
          message = format('listing_actions %s: approving requires approved_by = ''johnny'' (got %s)',
                           old.id, coalesce(quote_literal(new.approved_by), 'null'));
      end if;
      if length(btrim(coalesce(new.approval_ref, ''))) = 0 or length(btrim(new.approval_ref)) > 500 then
        raise exception using errcode = 'check_violation',
          message = format('listing_actions %s: approving requires approval_ref (1-500 chars): a reference to Johnny''s approving message', old.id);
      end if;
      new.approved_at := coalesce(new.approved_at, now());
      -- The card may have moved to pc since the proposal.
      if new.action in ('create', 'relist', 'reprice') then
        select * into v_pc from listing_action_pc_card(new.user_id, new.environment, new.card_id,
                                                       new.sku, new.listing_id, new.offer_id);
        if found and v_pc.category = 'pc' then
          raise exception using errcode = 'check_violation',
            message = format('listing_actions %s: card %s is now personal collection (category pc): %s cannot be approved; cancel it',
                             old.id, v_pc.card_id, new.action);
        end if;
      end if;
    end if;

    if new.status = 'rejected' and length(btrim(coalesce(new.decided_note, ''))) = 0 then
      raise exception using errcode = 'check_violation',
        message = format('listing_actions %s: rejecting requires decided_note (why)', old.id);
    end if;

    if new.status = 'blocked' and not v_exec and length(btrim(coalesce(new.decided_note, ''))) = 0 then
      raise exception using errcode = 'check_violation',
        message = format('listing_actions %s: blocking requires decided_note (why)', old.id);
    end if;

    if new.status in ('rejected', 'cancelled') or (new.status = 'blocked' and not v_exec) then
      new.decided_at := now();
    end if;
  end if;

  new.updated_at := now();
  return new;
end;
$$;

comment on function listing_actions_state_guard() is
  'BEFORE INSERT OR UPDATE on listing_actions: insert only as proposed; legal transitions only; payload immutable; approval needs approved_by = johnny + approval_ref; executor-only transitions need the transaction-local executor flag. A mistake guard, not a security boundary.';

drop trigger if exists listing_actions_state_guard on listing_actions;
create trigger listing_actions_state_guard
  before insert or update on listing_actions
  for each row execute function listing_actions_state_guard();

-- Rows are never deleted (the audit log's FK would refuse anyway); say so.
create or replace function listing_actions_no_delete()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  raise exception using errcode = 'check_violation',
    message = format('listing_actions %s: actions are never deleted; cancel or reject instead', old.id);
end;
$$;

drop trigger if exists listing_actions_no_delete on listing_actions;
create trigger listing_actions_no_delete
  before delete on listing_actions
  for each row execute function listing_actions_no_delete();

-- ===================================================== listing_action_events
-- Append-only. One row per status change, including the insert as proposed.
-- Written only by the AFTER trigger below (SECURITY DEFINER so no API role
-- needs INSERT on this table and nobody can forge a row directly).
create table if not exists listing_action_events (
  id            bigint generated always as identity primary key,
  action_id     bigint not null references listing_actions (id) on delete restrict,
  batch_id      uuid,
  old_status    text,
  new_status    text not null,
  approved_by   text,
  approval_ref  text,
  db_role       text not null,
  session_user_name text not null,
  at            timestamptz not null default now(),
  note          text
);

comment on table listing_action_events is
  'Append-only audit log of listing_actions status changes (insert = old_status null -> proposed). db_role = the role that wrote the change (current_user in the writing statement), session_user_name = session_user (the login role, e.g. authenticator for PostgREST, postgres for the connector). UPDATE / DELETE / TRUNCATE are blocked. Service role read only.';

create index if not exists listing_action_events_action on listing_action_events (action_id, id);
create index if not exists listing_action_events_batch  on listing_action_events (batch_id, id);

create or replace function listing_actions_log_event()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    insert into listing_action_events
      (action_id, batch_id, old_status, new_status, approved_by, approval_ref,
       db_role, session_user_name, note)
    values
      (new.id, new.batch_id, case when tg_op = 'INSERT' then null else old.status end, new.status,
       new.approved_by, new.approval_ref,
       coalesce(nullif(current_setting('listing_actions.actor_role', true), ''), current_user::text),
       session_user::text,
       case when new.status in ('failed', 'blocked') and new.error is not null then left(new.error, 500)
            else new.decided_note end);
  end if;
  return null;
end;
$$;

comment on function listing_actions_log_event() is
  'AFTER INSERT OR UPDATE on listing_actions: append one listing_action_events row per status change. SECURITY DEFINER only so API roles need no INSERT on the log; takes no arguments and reads only NEW/OLD.';

drop trigger if exists listing_actions_log_event on listing_actions;
create trigger listing_actions_log_event
  after insert or update on listing_actions
  for each row execute function listing_actions_log_event();

create or replace function listing_action_events_append_only()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  raise exception using errcode = 'insufficient_privilege',
    message = 'listing_action_events is append-only: no UPDATE, DELETE or TRUNCATE';
end;
$$;

drop trigger if exists listing_action_events_no_change on listing_action_events;
create trigger listing_action_events_no_change
  before update or delete on listing_action_events
  for each row execute function listing_action_events_append_only();

drop trigger if exists listing_action_events_no_truncate on listing_action_events;
create trigger listing_action_events_no_truncate
  before truncate on listing_action_events
  for each statement execute function listing_action_events_append_only();

-- ================================================== executor-only functions
-- Phase 2's executor is the only caller (service role). Phase 1 ships them so
-- the status machine is complete and tested; nothing in phase 1 calls them.
--
-- listing_action_claim: compare-and-swap approved -> executing. Returns the
-- claimed row, or NO row if it was not 'approved' (already claimed by a
-- concurrent run, cancelled, never approved). One execution per action id.
create or replace function listing_action_claim(p_action_id bigint)
returns setof listing_actions
language plpgsql
volatile
security invoker
set search_path = public, pg_temp
as $$
begin
  perform set_config('listing_actions.executor', 'on', true);
  return query
    with claimed as (
      update listing_actions
         set status = 'executing', attempts = attempts + 1
       where id = p_action_id and status = 'approved'
      returning *
    )
    select * from claimed;
  perform set_config('listing_actions.executor', 'off', true);
end;
$$;

-- listing_action_finish: executing -> succeeded | failed | blocked, with the
-- sanitized eBay response. Returns the row, or no row if it was not executing.
create or replace function listing_action_finish(
  p_action_id bigint, p_status text, p_http_status int, p_result jsonb, p_error text
)
returns setof listing_actions
language plpgsql
volatile
security invoker
set search_path = public, pg_temp
as $$
begin
  if p_status is null or p_status not in ('succeeded', 'failed', 'blocked') then
    raise exception using errcode = 'check_violation',
      message = format('listing_action_finish: status must be succeeded, failed or blocked, not %s', coalesce(p_status, 'null'));
  end if;
  if p_status in ('failed', 'blocked') and length(btrim(coalesce(p_error, ''))) = 0 then
    raise exception using errcode = 'check_violation',
      message = format('listing_action_finish: %s needs an error message', p_status);
  end if;
  perform set_config('listing_actions.executor', 'on', true);
  return query
    with finished as (
      update listing_actions
         set status = p_status, http_status = p_http_status, result = p_result,
             error = nullif(left(p_error, 2000), ''), executed_at = now()
       where id = p_action_id and status = 'executing'
      returning *
    )
    select * from finished;
  perform set_config('listing_actions.executor', 'off', true);
end;
$$;

revoke execute on function listing_action_claim(bigint) from public, anon, authenticated;
revoke execute on function listing_action_finish(bigint, text, int, jsonb, text) from public, anon, authenticated;
grant  execute on function listing_action_claim(bigint) to service_role;
grant  execute on function listing_action_finish(bigint, text, int, jsonb, text) to service_role;

revoke execute on function listing_action_pc_card(uuid, text, bigint, text, text, text) from public, anon, authenticated;
grant  execute on function listing_action_pc_card(uuid, text, bigint, text, text, text) to service_role;

-- The event writer and guards are trigger functions; nobody calls them.
revoke execute on function listing_actions_log_event() from public, anon, authenticated;

-- ================================================== listing_action_batches
-- What Bowser Jr. shows Johnny before asking for approval, and the outcome
-- afterwards. security_invoker: RLS on listing_actions applies.
create or replace view listing_action_batches with (security_invoker = on) as
select
  batch_id,
  environment,
  user_id,
  count(*)                                          as total,
  count(*) filter (where status = 'proposed')       as proposed,
  count(*) filter (where status = 'approved')       as approved,
  count(*) filter (where status = 'rejected')       as rejected,
  count(*) filter (where status = 'cancelled')      as cancelled,
  count(*) filter (where status = 'executing')      as executing,
  count(*) filter (where status = 'succeeded')      as succeeded,
  count(*) filter (where status = 'failed')         as failed,
  count(*) filter (where status = 'blocked')        as blocked,
  array_agg(distinct action order by action)        as actions,
  array_agg(distinct proposed_by order by proposed_by) as proposed_by,
  min(created_at)                                   as first_at,
  max(updated_at)                                   as last_at
from listing_actions
group by batch_id, environment, user_id;

comment on view listing_action_batches is
  'Per-batch rollup of listing_actions: counts by status, first/last activity. What Bowser Jr. shows Johnny before and after approval.';

-- ===================================================================== RLS
-- listing_actions: authenticated may SELECT its own rows, nothing else (there
-- is no UI; approvals come through the connector). anon: nothing. The
-- service role (API routes, connector, executor) keeps full table access —
-- the triggers are what constrain it — minus TRUNCATE, which skips row
-- triggers.
-- listing_action_events: service role SELECT only; written by the definer
-- trigger.
alter table listing_actions       enable row level security;
alter table listing_action_events enable row level security;

drop policy if exists own_listing_actions_select on listing_actions;
create policy own_listing_actions_select on listing_actions
  for select to authenticated
  using (user_id = auth.uid());

revoke all on table listing_actions from public, anon, authenticated;
grant  select on table listing_actions to authenticated;
grant  select, insert, update, delete on table listing_actions to service_role;
revoke truncate on table listing_actions from service_role;

revoke all on table listing_action_events from public, anon, authenticated, service_role;
grant  select on table listing_action_events to service_role;

revoke all    on table listing_action_batches from public, anon;
grant  select on table listing_action_batches to authenticated, service_role;

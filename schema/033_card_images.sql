-- 033_card_images.sql — front/back photos for owned inventory cards.
--
-- Additive. Nothing here touches `transactions`, tax views, or any `cards`
-- column, so net_cash and every cash figure are unchanged. Safe to run twice:
-- every step is guarded (IF NOT EXISTS, drop-and-recreate of a trigger /
-- policy, create-or-replace of a function / view, an UPDATE whose predicate
-- matches nothing the second time).
--
-- Needs 031 for cards_id_user_uniq (applied in prod, 20261128152523) and
-- 019/020 for the card-images bucket and its read/write policies. Does NOT
-- depend on 026 (still unapplied) or 032 (on main, still unapplied); uses
-- none of their objects. See docs/schema-migrations.md and
-- docs/card-images.md.
--
-- DO NOT APPLY without Johnny's go-ahead. Apply with apply_migration, name
-- 033_card_images, the file contents verbatim.
--
-- Adds:
--   card_images              — one row per (card, side, source). source is
--                              'upload' (Johnny's own photo) or 'psa' (a
--                              GetImagesByCertNumber scan pulled into the
--                              bucket). Both can exist for the same side.
--   card_images_guard        — BEFORE UPDATE: bumps updated_at; refuses to
--                              change user_id, card_id or source.
--   put_card_image()         — insert-or-replace one (card, side, source) row
--                              and hand back the replaced paths. Exists
--                              because ON CONFLICT cannot use a DEFERRABLE
--                              constraint as its arbiter.
--   swap_card_image_sides()  — swap front/back of the owner uploads only.
--   card_primary_images view — per (card, side) the image to show / list:
--                              upload, else PSA (only while the card has a
--                              cert_number), else no row.
--   storage                  — DELETE policy on the owner's folder (the
--                              bucket never had one) and a 15 MiB size limit.
--
-- Image precedence, per side (Johnny, 2026-12-01): an owner upload overrides;
-- otherwise the PSA scan; otherwise the side is missing. Raw cards (no cert)
-- use uploads only. web/lib/card-images/precedence.ts implements the same
-- rule for the app; keep the two in step.

-- ------------------------------------------------------------- card_images
create table if not exists card_images (
  id                bigint generated always as identity primary key,
  -- auth.uid() is NULL on the connector (no JWT). Writers outside the web
  -- app MUST supply user_id; the not null makes forgetting it an error.
  user_id           uuid not null default auth.uid() references auth.users (id),
  card_id           bigint not null,
  side              text not null check (side in ('front', 'back')),
  source            text not null default 'upload'
                    check (source in ('upload', 'psa')),
  storage_path      text not null,
  thumb_path        text,
  preview_path      text,
  ebay_path         text,
  width             integer not null check (width > 0),
  height            integer not null check (height > 0),
  bytes             integer not null check (bytes > 0),
  mime              text not null
                    check (mime in ('image/jpeg', 'image/png', 'image/webp')),
  sha256            text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  original_filename text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  -- One upload and one PSA scan per side. DEFERRABLE so a front/back swap
  -- can pass through the transient duplicate; IMMEDIATE everywhere else.
  -- Consequence: ON CONFLICT cannot name it — use put_card_image().
  constraint card_images_card_side_source_uniq
    unique (card_id, side, source) deferrable initially immediate,
  constraint card_images_storage_path_uniq unique (storage_path),
  -- The row's owner is the card's owner (same pattern as comps_history).
  constraint card_images_card_owner_fk foreign key (card_id, user_id)
    references cards (id, user_id) on delete cascade,
  -- Every object lives under <user_id>/cards/<card_id>/, so a row can never
  -- point at another owner's file or another card's folder.
  constraint card_images_paths_in_card_folder check (
        storage_path like user_id::text || '/cards/' || card_id::text || '/%'
    and (thumb_path   is null or thumb_path   like user_id::text || '/cards/' || card_id::text || '/%')
    and (preview_path is null or preview_path like user_id::text || '/cards/' || card_id::text || '/%')
    and (ebay_path    is null or ebay_path    like user_id::text || '/cards/' || card_id::text || '/%')
  )
);

comment on table card_images is
  'Front/back photographs of OWNED cards, one row per (card, side, source). Bytes live in the private card-images bucket; this table holds paths and metadata only. Per side the app shows and lists the source=upload row if present, else the source=psa row (cards with a cert_number only) — see view card_primary_images. A PSA pull never touches an upload row.';
comment on column card_images.user_id is
  'Owner. Must equal the card''s user_id (composite FK). Defaults to auth.uid(), which is NULL on the Supabase connector — connector writers must supply it.';
comment on column card_images.card_id is
  'The card photographed. Deleting the card deletes these rows (ON DELETE CASCADE); the Storage objects are left for a sweep of <user_id>/cards/<card_id>/.';
comment on column card_images.side is
  'front or back. Swapped by swap_card_image_sides() for uploads; the path is not renamed, so a path containing /front/ may hold the back.';
comment on column card_images.source is
  'upload = the owner''s own file (overrides PSA for that side). psa = GetImagesByCertNumber pull, stored in the bucket, never hotlinked. Unique per (card_id, side, source), so a PSA scan sits beside an owner photo without replacing it. Immutable.';
comment on column card_images.storage_path is
  'Full-resolution original inside card-images, e.g. <user_id>/cards/104/front/<uuid>.jpg. JPEG/PNG/WEBP are stored as uploaded (metadata stripped); HEIC/HEIF is converted to JPEG q92.';
comment on column card_images.thumb_path is
  'List thumbnail, WebP, fits 224 x 314 (5:7), never upscaled.';
comment on column card_images.preview_path is
  'Hover / editor-tile preview, WebP, fits 480 x 672 (5:7), never upscaled.';
comment on column card_images.ebay_path is
  'JPEG for eBay Media API createImageFromFile, written only when the original is over 12 MB or height + width > 15000. Null means storage_path already fits.';
comment on column card_images.width is 'Pixel width of storage_path after EXIF orientation was applied.';
comment on column card_images.height is 'Pixel height of storage_path after EXIF orientation was applied.';
comment on column card_images.bytes is 'Byte size of storage_path.';
comment on column card_images.mime is 'MIME type of storage_path: image/jpeg, image/png or image/webp (HEIC is never stored).';
comment on column card_images.sha256 is 'Lowercase hex SHA-256 of the stored storage_path bytes.';
comment on column card_images.original_filename is
  'File name the browser reported, or the PSA image URL''s last segment. Informational only.';

create index if not exists card_images_card_id_idx
  on card_images (card_id, side, source);

-- ------------------------------------------------------------------- guard
-- updated_at maintenance plus immutability of the row's identity. A PSA row
-- can never be turned into an upload (or back) by an UPDATE, and a row can
-- never move to another card or owner.
create or replace function card_images_guard()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if new.user_id is distinct from old.user_id
     or new.card_id is distinct from old.card_id
     or new.source  is distinct from old.source then
    raise exception using
      errcode = 'check_violation',
      message = format('card_images %s: user_id, card_id and source cannot change', old.id),
      hint    = 'Insert a new row (put_card_image) and delete the old one instead.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists card_images_guard on card_images;
create trigger card_images_guard
  before update on card_images
  for each row execute function card_images_guard();

-- ---------------------------------------------------------- put_card_image
-- Insert-or-replace the (card, side, source) row and return the paths it
-- replaced, so the caller can delete those objects. ON CONFLICT is not
-- usable here (deferrable arbiter), hence a function.
--
-- p_replace = false: an existing row is left alone and returned with
-- replaced = false (the PSA pull's default: never overwrite a PSA row).
-- Two concurrent calls for the same key: the loser's INSERT hits the
-- unique constraint, and it loops once to take the UPDATE path.
-- security invoker: in the web app RLS limits it to the caller's own cards;
-- a connector / service-role caller must pass p_user_id.
create or replace function put_card_image(
  p_card_id           bigint,
  p_side              text,
  p_source            text,
  p_storage_path      text,
  p_thumb_path        text,
  p_preview_path      text,
  p_ebay_path         text,
  p_width             integer,
  p_height            integer,
  p_bytes             integer,
  p_mime              text,
  p_sha256            text,
  p_original_filename text default null,
  p_replace           boolean default true,
  p_user_id           uuid default auth.uid()
)
returns table (
  id               bigint,
  replaced         boolean,
  written          boolean,
  old_storage_path text,
  old_thumb_path   text,
  old_preview_path text,
  old_ebay_path    text
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_old card_images%rowtype;
  v_id  bigint;
begin
  if p_user_id is null then
    raise exception using errcode = 'not_null_violation',
      message = 'put_card_image: no user (auth.uid() is null); pass p_user_id';
  end if;

  for attempt in 1 .. 2 loop
    select ci.* into v_old
      from card_images ci
     where ci.card_id = p_card_id and ci.side = p_side and ci.source = p_source
       for update;

    if found then
      if not p_replace then
        return query select v_old.id, false, false,
                            null::text, null::text, null::text, null::text;
        return;
      end if;
      update card_images ci
         set storage_path      = p_storage_path,
             thumb_path        = p_thumb_path,
             preview_path      = p_preview_path,
             ebay_path         = p_ebay_path,
             width             = p_width,
             height            = p_height,
             bytes             = p_bytes,
             mime              = p_mime,
             sha256            = p_sha256,
             original_filename = p_original_filename
       where ci.id = v_old.id;
      return query select v_old.id, true, true,
                          v_old.storage_path, v_old.thumb_path,
                          v_old.preview_path, v_old.ebay_path;
      return;
    end if;

    begin
      insert into card_images (user_id, card_id, side, source, storage_path,
                               thumb_path, preview_path, ebay_path, width,
                               height, bytes, mime, sha256, original_filename)
      values (p_user_id, p_card_id, p_side, p_source, p_storage_path,
              p_thumb_path, p_preview_path, p_ebay_path, p_width,
              p_height, p_bytes, p_mime, p_sha256, p_original_filename)
      returning card_images.id into v_id;
      return query select v_id, false, true,
                          null::text, null::text, null::text, null::text;
      return;
    exception when unique_violation then
      -- Only the (card, side, source) race is retried. A duplicate
      -- storage_path is a caller bug and is re-raised.
      if attempt = 2 or sqlerrm not like '%card_images_card_side_source_uniq%' then
        raise;
      end if;
    end;
  end loop;
end;
$$;

comment on function put_card_image(bigint, text, text, text, text, text, text, integer, integer, integer, text, text, text, boolean, uuid) is
  'Insert or replace the card_images row for (card, side, source); returns the replaced object paths for the caller to delete. p_replace=false leaves an existing row untouched (written=false). Use instead of ON CONFLICT, which cannot target the deferrable unique constraint.';

-- --------------------------------------------------- swap_card_image_sides
-- Swap front/back for owner uploads only; PSA rows are never touched. A
-- lone front becomes a back (and vice versa). The unique constraint is
-- DEFERRABLE because a two-row swap passes through a transient duplicate;
-- this defers it for the rest of the calling transaction, and it is checked
-- at commit (a PostgREST rpc call is one transaction).
--
-- Scoped to auth.uid(): on the connector (no JWT) it changes nothing, by
-- design. Returns the number of rows swapped (0, 1 or 2).
create or replace function swap_card_image_sides(p_card_id bigint)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  set constraints card_images_card_side_source_uniq deferred;
  update card_images
     set side = case side when 'front' then 'back' else 'front' end
   where card_id = p_card_id
     and source  = 'upload'
     and user_id = auth.uid();
  get diagnostics n = row_count;
  set constraints card_images_card_side_source_uniq immediate;
  return n;
end;
$$;

comment on function swap_card_image_sides(bigint) is
  'Swaps side front<->back on the caller''s source=upload rows for one card (PSA rows untouched). A lone front becomes a back. Returns rows changed. No-op without a signed-in user.';

-- ---------------------------------------------------------------------- RLS
-- Owner only, TO authenticated, as 028 / 029 / 031. The connector runs as
-- postgres (bypassrls) and is NOT restricted by it.
alter table card_images enable row level security;

drop policy if exists own_card_images on card_images;
create policy own_card_images on card_images
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all      on table card_images from anon;
revoke truncate on table card_images from authenticated;
grant select, insert, update, delete on table card_images to authenticated;

revoke all     on function put_card_image(bigint, text, text, text, text, text, text, integer, integer, integer, text, text, text, boolean, uuid) from public, anon;
grant  execute on function put_card_image(bigint, text, text, text, text, text, text, integer, integer, integer, text, text, text, boolean, uuid) to authenticated, service_role;
revoke all     on function swap_card_image_sides(bigint) from public, anon;
grant  execute on function swap_card_image_sides(bigint) to authenticated, service_role;

-- ------------------------------------------------------ card_primary_images
-- One row per (card, side) that has a usable image: the owner upload if
-- present, else the PSA scan — the PSA scan only while the card still has a
-- non-blank cert_number (raw cards are uploads only). A side with neither
-- has no row; the listing job treats a missing front as a hard stop.
--
-- No `where user_id = auth.uid()`, same reason as comps_latest: on the
-- connector auth.uid() is null. security_invoker + RLS on both tables limit
-- app users to their own rows; connector readers filter user_id themselves.
create or replace view card_primary_images with (security_invoker = on) as
select distinct on (ci.card_id, ci.side)
       ci.card_id,
       ci.side,
       ci.user_id,
       ci.id as image_id,
       ci.source,
       ci.storage_path,
       ci.thumb_path,
       ci.preview_path,
       ci.ebay_path,
       coalesce(ci.ebay_path, ci.storage_path) as listing_path,
       ci.width,
       ci.height,
       ci.bytes,
       ci.mime,
       ci.sha256,
       ci.updated_at
from card_images ci
join cards c on c.id = ci.card_id and c.user_id = ci.user_id
where ci.source = 'upload'
   or (ci.source = 'psa' and nullif(btrim(c.cert_number), '') is not null)
order by ci.card_id, ci.side, (ci.source = 'upload') desc, ci.id desc;

comment on view card_primary_images is
  'Per (card_id, side): the image to display and list. source=upload wins; else source=psa if the card has a cert_number; else no row. listing_path = ebay_path when set, else storage_path. security_invoker: app users see their own rows; the connector (postgres) sees all and must filter user_id.';

revoke all    on table card_primary_images from anon;
grant  select on table card_primary_images to authenticated;

-- ------------------------------------------------------------------ storage
-- 15 MiB matches Daisy's cap and is under the Free plan's 50 MB upload max.
-- Do NOT set allowed_mime_types on the shared bucket: buying / releases
-- still accept GIF, which card photos do not. Card-photo types are checked
-- in the sign / finalize routes instead.
update storage.buckets
   set file_size_limit = 15728640  -- 15 * 1024 * 1024
 where id = 'card-images'
   and file_size_limit is distinct from 15728640;

-- The bucket had SELECT / INSERT / UPDATE (019 / 020) and no DELETE, so
-- replacing a buying or release image silently leaked the old object. Same
-- folder rule: the first path segment must be the caller's uid.
drop policy if exists own_card_images_delete on storage.objects;
create policy own_card_images_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'card-images'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

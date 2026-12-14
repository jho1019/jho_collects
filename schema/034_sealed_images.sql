-- 034_sealed_images.sql — one product photo per sealed PRODUCT.
--
-- Additive. Nothing here touches `transactions`, `cards`, the tax or profit
-- views, or the sealed_inventory view, so net_cash and every cash figure are
-- unchanged. Safe to run twice: every step is guarded (IF NOT EXISTS,
-- create-or-replace of a function / view, drop-and-recreate of a trigger /
-- policy, ON CONFLICT DO NOTHING for the bucket).
--
-- Depends only on 028 (sealed_products). Does NOT need 029–032 or 033
-- (card_images, PR #55, unmerged — 033 is reserved for it). See
-- docs/sealed-products.md "Photos" and docs/schema-migrations.md.
--
-- DO NOT APPLY without Johnny's go-ahead. Apply with apply_migration, name
-- 034_sealed_images, the file contents verbatim.
--
-- Adds:
--   sealed_product_key(text)        — IMMUTABLE: lower(collapse-whitespace(btrim)).
--                                     web/lib/sealed-images/key.ts mirrors it.
--   sealed_products.product_key     — generated, stored: the photo key.
--   sealed_products.hide_stock_image— per-unit flag; the lot editor writes it
--                                     to every unit of a lot. A lot hides its
--                                     STOCK photo iff every unit has it true.
--   sealed_images                   — one row per (user, product_key, source),
--                                     source 'upload' (owner photo, wins) or
--                                     'stock' (official/retailer shot).
--   sealed_images_guard             — BEFORE UPDATE: updated_at; user_id,
--                                     source immutable; product_key changes
--                                     only through sealed_images_rekey().
--   put_sealed_image()              — insert-or-replace one (key, source) row,
--                                     returns the replaced paths.
--   sealed_images_rekey()           — move a product's photos to a new key.
--   sealed_products_rekey_images    — AFTER UPDATE OF product_name: a rename
--                                     takes the photos along once no unit is
--                                     left on the old key.
--   sealed_display_images view      — per (user, product_key): upload / stock
--                                     ids and the winner (ignores the per-lot
--                                     hide flag, which the app applies).
--   storage                         — private bucket 'sealed-images' + owner
--                                     folder policies.
--
-- Precedence (Johnny, 2026-12-05): owner upload; else stock unless the lot
-- hides stock; else none. web/lib/sealed-images/precedence.ts implements the
-- same rule for the app; keep the two in step.

-- ------------------------------------------------------ sealed_product_key
-- \s on this ICU database matches 9–13, 1C–1F, 20, 85, A0, 1680, 2000–200A,
-- 2028, 2029, 202F, 205F, 3000; btrim strips only ' '. key.ts uses exactly
-- that class. PUBLIC keeps EXECUTE: it is pure and reads no data, and the
-- generated column below calls it.
create or replace function sealed_product_key(p text)
returns text
language sql
immutable
strict
parallel safe
set search_path = pg_catalog, pg_temp
as $$
  select lower(regexp_replace(btrim(p), '\s+', ' ', 'g'))
$$;

comment on function sealed_product_key(text) is
  'Photo key for a sealed product name: btrim, collapse whitespace runs to one space, lower-case. IMMUTABLE (used by sealed_products.product_key). Mirrored by web/lib/sealed-images/key.ts.';

-- ----------------------------------------------- sealed_products additions
alter table sealed_products
  add column if not exists product_key text
    generated always as (sealed_product_key(product_name)) stored;

alter table sealed_products
  add column if not exists hide_stock_image boolean not null default false;

comment on column sealed_products.product_key is
  'Generated: sealed_product_key(product_name). Keys sealed_images: one photo per product, shared by every unit and every lot of it. Never write to it.';
comment on column sealed_products.hide_stock_image is
  'Per unit, written to every unit of a lot by the lot editor. A lot (or lot-less unit) hides the STOCK photo iff every unit has it true. Never hides an owner upload.';

create index if not exists sealed_products_product_key
  on sealed_products (user_id, product_key);

-- ----------------------------------------------------------- sealed_images
create table if not exists sealed_images (
  id                bigint generated always as identity primary key,
  -- auth.uid() is NULL on the connector (no JWT). Writers outside the web
  -- app MUST supply user_id; not null makes forgetting it an error.
  user_id           uuid not null default auth.uid() references auth.users (id),
  product_key       text not null,
  source            text not null check (source in ('upload', 'stock')),
  storage_path      text not null,
  thumb_path        text not null,
  width             integer not null check (width > 0),
  height            integer not null check (height > 0),
  bytes             integer not null check (bytes > 0),
  mime              text not null default 'image/webp' check (mime = 'image/webp'),
  sha256            text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  source_url        text,
  original_filename text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  constraint sealed_images_key_normalized check (
    product_key <> '' and product_key = sealed_product_key(product_key)
  ),
  constraint sealed_images_source_url_stock_only check (
    source = 'stock' or source_url is null
  ),
  constraint sealed_images_user_key_source_uniq unique (user_id, product_key, source),
  constraint sealed_images_storage_path_uniq unique (storage_path),
  -- Every object lives under <user_id>/sealed/ (never the incoming/ temp
  -- folder), so a row can never point at another owner's file.
  constraint sealed_images_paths_in_sealed_folder check (
        storage_path like user_id::text || '/sealed/%'
    and thumb_path   like user_id::text || '/sealed/%'
    and storage_path not like user_id::text || '/sealed/incoming/%'
    and thumb_path   not like user_id::text || '/sealed/incoming/%'
  )
);

comment on table sealed_images is
  'Sealed product photos, one row per (user_id, product_key, source). Keyed by PRODUCT (sealed_products.product_key), not lot or unit. source=upload (owner photo) always wins; source=stock (official/retailer shot) shows unless the lot hides stock. Bytes live in the private sealed-images bucket; this table holds paths and metadata only.';
comment on column sealed_images.product_key is
  'sealed_product_key(product_name) of the product. Already normalized (check). Follows a rename via sealed_products_rekey_images.';
comment on column sealed_images.source is 'upload = the owner''s photo; stock = pre-sourced product shot. Immutable.';
comment on column sealed_images.storage_path is 'Main image: <user_id>/sealed/<source>/<uuid>.webp, long edge <= 600 px, WebP q80, never upscaled.';
comment on column sealed_images.thumb_path is 'Thumb: <user_id>/sealed/<source>/<uuid>_t.webp, long edge 96 px.';
comment on column sealed_images.width is 'Pixel width of storage_path.';
comment on column sealed_images.height is 'Pixel height of storage_path.';
comment on column sealed_images.bytes is 'Byte size of storage_path.';
comment on column sealed_images.sha256 is 'Lowercase hex SHA-256 of storage_path''s bytes.';
comment on column sealed_images.source_url is 'Stock only: where the image was sourced (retailer / manufacturer page or file URL).';
comment on column sealed_images.original_filename is 'File name the browser or manifest reported. Informational only.';

-- ------------------------------------------------------------------- guard
create or replace function sealed_images_guard()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if new.user_id is distinct from old.user_id
     or new.source is distinct from old.source then
    raise exception using
      errcode = 'check_violation',
      message = format('sealed_images %s: user_id and source cannot change', old.id),
      hint    = 'Insert a new row (put_sealed_image) and delete the old one instead.';
  end if;
  if new.product_key is distinct from old.product_key
     and coalesce(current_setting('jho.sealed_images_rekey', true), '') <> 'on' then
    raise exception using
      errcode = 'check_violation',
      message = format('sealed_images %s: product_key changes only through sealed_images_rekey()', old.id),
      hint    = 'Rename the product in sealed_products; the photos follow.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists sealed_images_guard on sealed_images;
create trigger sealed_images_guard
  before update on sealed_images
  for each row execute function sealed_images_guard();

-- ------------------------------------------------------- put_sealed_image
-- Insert-or-replace the (user, key, source) row and return the paths it
-- replaced so the caller can delete those objects. p_product_key is
-- normalized here, so a raw product name works too. Two concurrent calls:
-- the loser's INSERT hits the unique constraint and loops once to UPDATE.
-- security invoker: RLS limits app callers to their own rows; a connector
-- caller must pass p_user_id.
create or replace function put_sealed_image(
  p_product_key       text,
  p_source            text,
  p_storage_path      text,
  p_thumb_path        text,
  p_width             integer,
  p_height            integer,
  p_bytes             integer,
  p_sha256            text,
  p_source_url        text default null,
  p_original_filename text default null,
  p_user_id           uuid default auth.uid()
)
returns table (
  id               bigint,
  replaced         boolean,
  old_storage_path text,
  old_thumb_path   text
)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_key text := sealed_product_key(p_product_key);
  v_old sealed_images%rowtype;
  v_id  bigint;
begin
  if p_user_id is null then
    raise exception using errcode = 'not_null_violation',
      message = 'put_sealed_image: no user (auth.uid() is null); pass p_user_id';
  end if;
  if v_key is null or v_key = '' then
    raise exception using errcode = 'check_violation',
      message = 'put_sealed_image: product key is empty';
  end if;

  for attempt in 1 .. 2 loop
    select si.* into v_old
      from sealed_images si
     where si.user_id = p_user_id and si.product_key = v_key and si.source = p_source
       for update;

    if found then
      update sealed_images si
         set storage_path      = p_storage_path,
             thumb_path        = p_thumb_path,
             width             = p_width,
             height            = p_height,
             bytes             = p_bytes,
             sha256            = p_sha256,
             source_url        = p_source_url,
             original_filename = p_original_filename
       where si.id = v_old.id;
      return query select v_old.id, true, v_old.storage_path, v_old.thumb_path;
      return;
    end if;

    begin
      insert into sealed_images (user_id, product_key, source, storage_path, thumb_path,
                                 width, height, bytes, sha256, source_url, original_filename)
      values (p_user_id, v_key, p_source, p_storage_path, p_thumb_path,
              p_width, p_height, p_bytes, p_sha256, p_source_url, p_original_filename)
      returning sealed_images.id into v_id;
      return query select v_id, false, null::text, null::text;
      return;
    exception when unique_violation then
      -- Only the (user, key, source) race is retried; a duplicate
      -- storage_path is a caller bug and is re-raised.
      if attempt = 2 or sqlerrm not like '%sealed_images_user_key_source_uniq%' then
        raise;
      end if;
    end;
  end loop;
end;
$$;

comment on function put_sealed_image(text, text, text, text, integer, integer, integer, text, text, text, uuid) is
  'Insert or replace the sealed_images row for (user, sealed_product_key(p_product_key), source); returns the replaced object paths for the caller to delete (replaced=false on a fresh insert).';

-- ----------------------------------------------------- sealed_images_rekey
-- Move one owner's photos from p_old to p_new. A source that already exists
-- at p_new wins; the moved one is deleted (its Storage objects are left as
-- orphans under <user_id>/sealed/ for a later sweep). Returns rows moved.
create or replace function sealed_images_rekey(p_user_id uuid, p_old text, p_new text)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  if p_user_id is null or p_old is null or p_new is null or p_old = p_new then
    return 0;
  end if;

  delete from sealed_images o
   where o.user_id = p_user_id and o.product_key = p_old
     and exists (select 1 from sealed_images k
                  where k.user_id = p_user_id and k.product_key = p_new and k.source = o.source);

  perform set_config('jho.sealed_images_rekey', 'on', true);
  update sealed_images
     set product_key = p_new
   where user_id = p_user_id and product_key = p_old;
  get diagnostics n = row_count;
  perform set_config('jho.sealed_images_rekey', 'off', true);
  return n;
end;
$$;

comment on function sealed_images_rekey(uuid, text, text) is
  'Re-key one owner''s sealed_images rows from p_old to p_new; an existing (p_new, source) row wins and the moved duplicate is deleted (objects left orphaned). Called by sealed_products_rekey_images.';

-- ------------------------------------------------- rename follows the photo
-- AFTER ROW triggers fire once the whole statement has run, so a lot rename
-- (one UPDATE over N units) sees every unit already renamed: the first
-- firing moves the photos, the rest find nothing at the old key.
create or replace function sealed_products_rekey_images()
returns trigger
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
begin
  if old.product_key is not distinct from new.product_key then
    return null;
  end if;
  if exists (select 1 from sealed_products
              where user_id = old.user_id and product_key = old.product_key) then
    return null;  -- another unit still uses the old key; its photo stays
  end if;
  perform sealed_images_rekey(old.user_id, old.product_key, new.product_key);
  return null;
end;
$$;

drop trigger if exists sealed_products_rekey_images on sealed_products;
create trigger sealed_products_rekey_images
  after update of product_name on sealed_products
  for each row execute function sealed_products_rekey_images();

-- ---------------------------------------------------------------------- RLS
alter table sealed_images enable row level security;

drop policy if exists own_sealed_images on sealed_images;
create policy own_sealed_images on sealed_images
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

revoke all      on table sealed_images from anon;
revoke truncate on table sealed_images from authenticated;
grant select, insert, update, delete on table sealed_images to authenticated;

revoke all     on function put_sealed_image(text, text, text, text, integer, integer, integer, text, text, text, uuid) from public, anon;
grant  execute on function put_sealed_image(text, text, text, text, integer, integer, integer, text, text, text, uuid) to authenticated, service_role;
revoke all     on function sealed_images_rekey(uuid, text, text) from public, anon;
grant  execute on function sealed_images_rekey(uuid, text, text) to authenticated, service_role;
revoke all     on function sealed_products_rekey_images() from public, anon;
revoke all     on function sealed_images_guard() from public, anon;

-- ---------------------------------------------------- sealed_display_images
-- One row per (user_id, product_key) that has any photo. source/storage_path/
-- thumb_path are the PRODUCT-level winner (upload, else stock). The per-lot
-- hide_stock_image flag is not applied here — a product can be in a hidden
-- and a shown lot at once; the app applies it (precedence.ts). stock_* are
-- exposed so a hidden-stock lot can be resolved without a second query.
create or replace view sealed_display_images with (security_invoker = on) as
select
  si.user_id,
  si.product_key,
  max(si.id) filter (where si.source = 'upload')            as upload_id,
  max(si.id) filter (where si.source = 'stock')             as stock_id,
  case when bool_or(si.source = 'upload') then 'upload' else 'stock' end as source,
  coalesce(max(si.storage_path) filter (where si.source = 'upload'),
           max(si.storage_path) filter (where si.source = 'stock')) as storage_path,
  coalesce(max(si.thumb_path)   filter (where si.source = 'upload'),
           max(si.thumb_path)   filter (where si.source = 'stock')) as thumb_path
from sealed_images si
group by si.user_id, si.product_key;

comment on view sealed_display_images is
  'Per (user_id, product_key): upload_id, stock_id and the product-level winner (upload, else stock). Does NOT apply the per-lot hide_stock_image flag; the app does. security_invoker: app users see their own rows.';

revoke all    on table sealed_display_images from anon;
grant  select on table sealed_display_images to authenticated;

-- ------------------------------------------------------------------ storage
-- Private. 15 MiB because the browser uploads the raw original to
-- <user_id>/sealed/incoming/<uuid> first; finalize stores tens-of-KB WebP.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('sealed-images', 'sealed-images', false, 15728640,
        array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'])
on conflict (id) do nothing;

drop policy if exists own_sealed_images_select on storage.objects;
create policy own_sealed_images_select on storage.objects
  for select to authenticated
  using (bucket_id = 'sealed-images' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists own_sealed_images_insert on storage.objects;
create policy own_sealed_images_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'sealed-images' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists own_sealed_images_update on storage.objects;
create policy own_sealed_images_update on storage.objects
  for update to authenticated
  using (bucket_id = 'sealed-images' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'sealed-images' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists own_sealed_images_delete on storage.objects;
create policy own_sealed_images_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'sealed-images' and (storage.foldername(name))[1] = auth.uid()::text);

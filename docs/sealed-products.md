# Sealed products

Hobby boxes, blasters, megas, packs, hangers and cases. Schema in
`schema/028_sealed_products.sql`; types and pure helpers in
`web/lib/sealedProducts.ts`. Not applied to the live database yet.

New sealed stock goes in `sealed_products`, never in `cards`. `cards.category`
still has a `sealed` value from 025 ("resale stock tracked as its own line").
Nothing writes it now. It is left alone in this migration; whether to drop it
is an open question.

## One row per unit

Each row is one physical box or pack. There is no `qty` column.

- Status belongs to one box. Of four blasters, one can be held, one listed,
  one sold and one opened at the same time. A qty row would have to split, or
  end up half sold and half opened.
- Each unit has one `acquisition_cost` and one `sale_transaction_id`, the same
  as a card. Profit works the same way. There is no average cost to keep and
  no way to sell more than you have.
- Volume is small: boxes and packs, not thousands of raw cards.

"Bought 4 of this blaster for $110" is four rows that share a `lot_id`, each
costing $27.50. The writer supplies the `lot_id` (a uuid) and splits the cost.
`unitsForPurchase()` does both and puts any leftover cents on the first units
($100 for 3 is 33.34, 33.33, 33.33), so the units add back to the total.

There is no events table. A sale is an ordinary `transactions` row. Opening a
box is a status change on the unit.

## Columns

| Column | Meaning |
|---|---|
| `id`, `user_id` | Identity key; owner (defaults to `auth.uid()`). |
| `lot_id` | Same value on units bought together. Null = a standalone unit. |
| `sku` | eBay Custom label. Unique per owner when set. |
| `product_name` | As spoken: "2025 Prizm Basketball Hobby". Becomes the sale row's description. |
| `year`, `manufacturer`, `sport` | Free text. Used to tell two boxes apart. |
| `product_type` | `hobby`, `blaster`, `mega`, `pack`, `case`, `hanger`, `other`. |
| `category` | `business` (default) or `pc`. Its own check, not `card_category`, because that enum's `sealed` and `riftbound` mean nothing here. |
| `intent` | `hold` or `sell` for a business unit; null = undecided. Always null for `pc`. |
| `status` | `held`, `listed`, `sold`, `opened`. `sold` and `opened` are final. |
| `acquisition_cost`, `acquired_on` | What this one unit cost, and when. Null cost = unknown. |
| `acquisition_transaction_id` | The purchase row, if recorded. Units of a lot may share it. |
| `est_value`, `est_value_source`, `est_valued_on` | Market estimate for the dashboard. Never a cost, never COGS. Same as `cards.est_value`. |
| `location`, `notes` | Free text. |
| `list_channel`, `list_price`, `listed_on` | Where and for how much it is up. Never income. |
| `sale_transaction_id`, `exited_on` | The sale row and its date. Units sold together share one sale row. |
| `opened_on` | The day it was opened. Required when `status = 'opened'`. |
| `created_at`, `updated_at` | `updated_at` is kept by trigger `sealed_products_set_updated_at`. |
| `search_text` | Generated from name, year, manufacturer, sport, type. Trigram indexed. Never write. |

Constraints: `sold_products_have_a_sale`, `opened_products_have_opened_on`,
`sealed_products_intent_null_for_pc`, non-negative money, and
`unique (id, user_id)` so a later link table can point at a unit with a
composite FK (as `bulk_lot_events` does).

## Functions

All `SECURITY INVOKER`, pinned `search_path`, scoped to `auth.uid()`.
EXECUTE goes to `authenticated` only.

- `sell_sealed_product(p_id, p_item_amount, p_platform, …, p_deal_id)` —
  mirrors `sell_card()`. Locks the unit, rejects it if it is missing, sold or
  opened, writes one sale row (`qty = 1`, description = `product_name`), and
  marks the unit sold. One transaction.
- `sell_sealed_lot(p_lot_id, p_qty, p_item_amount, p_platform, …)` — "sold 2
  of the 4 blasters for $60". Locks held or listed units of that lot, lowest
  id first, and takes `p_qty`. Fewer on hand is an error. Writes ONE sale row
  with `qty = p_qty`, and every sold unit points at it, so that sale's cost is
  the sum of their `acquisition_cost`. `p_lot_id` must be set and `p_qty ≥ 1`.
  The description is the product name. If the units' names differ, it is the
  first name plus "+ N other".
- `open_sealed_product(p_id, p_opened_on, p_notes)` — see below.
- `find_sealed_products(q)` — held and listed units, ranked like `find_cards`
  (similarity or word similarity ≥ 0.5). Returns year, manufacturer, type,
  cost, acquired date, lot and status so two boxes can be told apart. Limit 10.

## Opening a box

`open_sealed_product()` sets `status = 'opened'` and `opened_on`, and appends
`p_notes` to `notes`. It writes no `transactions` row: opening moves no cash.
`acquisition_cost` stays on the unit. It creates and changes no `cards` row.
Spreading the box's cost onto the cards pulled from it is deferred; this
migration only records the opening.

## PC guard

Same rule as cards (027). Trigger `sealed_products_pc_guard` rejects
`category = 'pc'` with status `listed` or `sold`, SQLSTATE `23514`, no
override. The hint says to change the category first. Opening a PC box is
allowed. Because the rule is in the database, `sell_sealed_product()` and
`sell_sealed_lot()` fail on a PC unit and their sale row rolls back with it.
`sell_sealed_lot()` does not skip PC units in a lot: a lot is one purchase,
so a PC unit in it is a mistake, and the whole sale fails.

## RLS

Policy `own_sealed_products`, `for all to authenticated`, owner only on both
`using` and `with check`. `anon` has no privileges on the table or on
`sealed_inventory`. `authenticated` has select, insert, update and delete, but
not TRUNCATE (RLS does not check it).

## Profit and dashboard: integration points, not wired

- **Sale profit.** Wired in the app (TS only). A sealed sale is a normal
  sale row, so `net_cash` and every cash figure already include it.
  `web/lib/dashboard/profit.ts` `saleProfits()` now subtracts the
  `acquisition_cost` of sold, non-pc `sealed_products` linked by
  `sale_transaction_id`, exactly like a linked card's cost (null cost counts
  0 and flags missing cost). A sealed-only sale's category is `sealed`
  (Sports side). It is never a "best flip". The dashboard loads sold units in
  `loadSoldSealed()` (`web/lib/dashboard/load.ts`), failure-tolerant: an
  unreadable table counts as no sealed. **The unapplied 026 `sale_profit`
  view is still card-only** and must gain the same sealed join (and so depend
  on 028) before 026 is ever applied.
- **On-hand value.** View `sealed_inventory` (security invoker, own rows) is
  on-hand business stock: `status in ('held', 'listed')` and not pc. Columns:
  `units_on_hand`, `units_held`, `units_listed`, `units_without_cost`,
  `units_without_price`, `known_cost_basis`, `estimated_value`.
  `estimated_value` adds only the estimates that exist and is null when there
  are none. A missing estimate is not $0. `sealedTotals()` is the client-side
  mirror.
- **COGS.** `tracked_inventory` and the tax views are unchanged, the same
  deferral as bulk lots. Whether on-hand sealed cost counts toward ending
  inventory is Johnny's call.
- **Dashboard.** Built read-only (TE-19). Held sealed (held + listed, pc
  included; `isSealedHeld` in `web/lib/sealedView.ts`) is a fourth violet
  "Sealed" segment in the Inventory board's headline total, valued at
  est_value falling back to cost, and never mixed into the card groups. Its
  known-cost and vs-cost lines include held sealed (cost of units with one;
  gap over units with both an est and a cost). The
  SEALED · HELD board below it breaks it down (`web/lib/dashboard/sealedBoard.ts`).

## Write path

`web/lib/sealedEdit.ts` (pure validation, shared with the form),
`web/lib/sealedWrites.ts` (data layer over a SupabaseClient) and
`web/app/(app)/inventory/sealedActions.ts` (server actions, user session
only). Create inserts one row per unit under one new `lot_id` in a single
insert; a lot entered as sold is inserted held and then sold by ONE
`sell_sealed_lot` call (one sale row, qty N, amount = N × per-unit price in
exact cents), with the inserted rows deleted if the sale fails. Unit edits
use `sell_sealed_product` / `open_sealed_product` for sold / opened; sold
and opened are final. Lot edits update every unit in one statement and can
add units. `sellSealedLot` sells N on-hand units of a lot as one sale.
Deletes remove sealed rows only; see DECISIONS.md "Deleting a sold sealed
unit leaves its sale in the ledger".

Local end-to-end check (local stack only; refuses any other host), from
`web/`: `npx tsx --conditions=react-server scripts/sealed-edit-local-e2e.ts`.

## Editing

The Sealed tab (`/inventory?view=sealed`) edits through one drawer,
`web/components/SealedEditor.tsx` (Daisy's sealed forms spec, Dec 5 2026): a
480px right drawer from 700px up, a 92vh bottom sheet below. Form state and
"what to send" are `web/lib/sealedForm.ts`; every rule is `sealedEdit.ts`,
run on blur and on Save in the browser and again by the server action. Edits
send only the fields that changed.

| Entry | Form | Writes |
|---|---|---|
| "+ ADD SEALED" (tab row) | ADD | `createSealed`: N rows under one new `lot_id` (qty 1–24), cost per unit on each, est stamped `manual` / today if typed. Entered sold: one `sell_sealed_lot` sale row for qty × price. |
| Group header pencil | LOT EDIT | `updateSealedLotAction`: product fields, cost per unit, purchase date, location on every unit (sold ones too: cost feeds profit). Qty only goes up; each +1 inserts a held unit copying the lot. |
| Unit row pencil | UNIT EDIT | `updateSealedUnitAction`: est, intent, location, notes, status of one unit. "Edit lot ›" swaps to LOT EDIT in place. |
| Qty-1 (lot of 1 or no `lot_id`) header pencil | Both sections | Lot part first, then the unit part. A unit with no `lot_id` shows its product fields read-only. Its unit row has no pencil of its own. |

Qty-1 groups render with the same collapsible lot header as a multi-unit lot
(thumb, name, type, GAP, chevron, pencil; no "× N"); expanding shows the same
COST · EST line and unit row a lot shows. Every sealed card starts collapsed,
whatever its unit count (Johnny, Dec 14 2026); the chevron / title expands it.
This departs from Daisy's spec, which had lots of 3 units or fewer expanded by
default and a lot of one / null `lot_id` as a single row.

Est value: typing a value different from the stored one makes it manual
(violet M, "Manual · today"). A stored non-manual estimate shows as
its source label and date ("eBay sold $520.00 · Dec 2"; raw tokens are never
shown) with a "Reset to eBay sold" link that puts the stored value back, which
then isn't sent, so its source stays. No link when the stored source is manual.

Status transitions: held ⇄ listed; held / listed → sold (needs a price;
"Sold on" channel is required, no default; written by `sell_sealed_product`) or →
opened (`open_sealed_product`, opened today). Listed → held clears list
price, date and channel. Sold and opened are final: UNIT EDIT shows them as
read-only text with the date. PC units can't be listed or sold and have no
intent.

Delete (edit forms only, bottom of the drawer, inline confirm): "Delete
unit" removes that row; "Delete lot (N units)" removes every unit of the lot.
The last unit gone is the lot gone (a lot is only a shared `lot_id`).
Deleting a sold unit never deletes its sale: the ledger row stays (cash
moved) and reads as missing cost in profit. The confirm says so.

## Photos

One photo per **product**, shared by every unit and every lot of it
(`schema/034_sealed_images.sql`, not applied in prod; see DECISIONS.md
"Sealed photos are keyed by product"). Phase 1 is data, storage and server;
phase 2 is the UI ("Photos UI" below).

- **Key.** `sealed_products.product_key` is generated:
  `sealed_product_key(product_name)` = btrim, collapse whitespace runs to one
  space, lower-case. `web/lib/sealed-images/key.ts` mirrors it;
  `scripts/sealed-images-verify.ts` checks parity against the database.
- **Rows.** `sealed_images`, one per `(user_id, product_key, source)`.
  `source = 'upload'` is the owner's photo; `'stock'` is a pre-sourced
  official/retailer shot (`source_url` says where from). Paths must sit under
  `<user_id>/sealed/` and never in `incoming/`. Owner-only RLS.
- **Precedence.** Owner upload, always. Else stock, unless the lot hides
  stock. Else none. `lib/sealed-images/precedence.ts`; the view
  `sealed_display_images` gives the product-level winner without the per-lot
  hide flag.
- **Hide stock.** `sealed_products.hide_stock_image`, written to every unit
  by the lot editor (`updateSealedLotAction` with `hide_stock_image`);
  `add_units` copies it. A lot hides stock iff every unit has it. It never
  hides an owner upload.
- **Rename.** Renaming a product moves its photos to the new key once no
  unit is left on the old key (trigger `sealed_products_rekey_images`). If
  the new key already has a photo of that source, the existing one wins and
  the moved one's row is deleted; its objects stay as orphans.
- **Delete.** Deleting the last unit of a product removes its owner upload
  (row + objects) in `deleteSealedUnit` / `deleteSealedLot`. Best effort: a
  storage failure never fails the delete. Stock rows stay (catalog).
- **Storage.** Private bucket `sealed-images` (15 MiB, jpeg/png/webp/heic/heif,
  owner-folder policies). `<uid>/sealed/incoming/<uuid>` is the raw browser
  upload, deleted by finalize. `<uid>/sealed/<source>/<uuid>.webp` is the
  main image (long edge ≤ 600 px, WebP q80, never upscaled) and
  `<uuid>_t.webp` the 96 px thumb. EXIF orientation is baked in and all
  metadata stripped; HEIC goes through heic-decode. Files are tens of KB.
- **Routes** (session client, JSON only, 401 without a user):
  `POST /api/sealed-images/sign {}` → `{path, token, signedUrl}`;
  `POST /api/sealed-images/finalize {incomingPath, productName|productKey}`
  stores the owner upload (replacing the old one) and returns the resolved
  image; `POST /api/sealed-images/remove {productKey}` deletes the owner
  upload. None of them touch a stock row.
- **Reads.** `loadDisplayImages(client, units)` → per Sealed-tab group
  (`lot_id`, else `unit-{id}`), one `sealed_images` read and one
  `createSignedUrls` call, 1 h URLs.
- **Drawer read.** `loadSealedPhotos(client, units)` is loadDisplayImages
  plus what the drawer needs: per group the shown image, the product's
  upload AND stock URLs (whichever shows) and the lot's hide flag, as a plain
  object for the client. Same one `sealed_images` read and ONE
  `createSignedUrls` call; it also signs a stock image hidden behind an
  upload or a hide. `/inventory?view=sealed` calls it once after the units
  query; a failure only drops the photos.
- **Stock seed (local only).** `npx tsx scripts/sealed-images-seed.ts
  [manifest]` (default `/workspace/sealed-photos/manifest.json`). Refuses any
  non-localhost Supabase URL and reads only `web/.env.local`, never the shell
  environment. Re-running replaces the same rows. Check with
  `npx tsx scripts/sealed-images-verify.ts`; SQL-level checks (rolled back) in
  `node scripts/sealed-images-sql-check.mjs`.

### Photos UI

Daisy's sealed photos spec (Dec 5 2026); drop zone / progress / error
visuals from the card photo spec §3. `components/SealedPhoto.tsx` renders,
`lib/sealed-images/photoState.ts` (pure, tested) decides, `sp-` classes in
`app/(app)/inventory/sealed.css`.

- **Sealed tab.** A square thumb (contain, 4px padding, 6px radius, 1px
  line, well `#0a0f1c` / board-2 light) on group headers
  (qty-1 groups included) only, never unit rows: 44×44 between the pencil and the name at ≥700px
  (group header 56px tall), 40×40 top-aligned with the name block below.
  `<img loading="lazy" decoding="async">` on the 96px thumb, alt = product
  name. Fine-pointer hover for 300 ms shows a 200px preview of the **main**
  image captioned "Stock image" / "Your photo", portalled to `<body>`
  (never clipped), closed by leave / scroll / Escape, `aria-hidden`.
  Click opens a single-image lightbox (#04060a at 95%, ×/Esc/backdrop,
  focus held on × and restored). No photo (none, hidden, nothing sourced):
  the same square, dashed, box icon, not interactive. The dashboard gets
  no photo.
- **Drawer block** at the top of PRODUCT in ADD, LOT EDIT and the
  standalone (combined) form: tile 120 / 96px, source line YOUR PHOTO /
  STOCK IMAGE / NO PHOTO, "Upload your own" or "Replace", "Remove" (owner
  photo only, inline confirm naming what shows next), "Wrong box? Hide
  stock image" / "Show stock image". The tile is a button: click/tap opens
  `<input type=file accept="image/*">` (no `capture`), drop on it uploads.
  Files are checked first (`checkPhotoFile`: JPG/PNG/WEBP/HEIC, ≤ 15 MB;
  HEIC by extension when the browser gives no type); a bad one shows "Use
  JPG, PNG, HEIC or WEBP under 15 MB" and nothing is sent.
- **Upload.** `lib/sealed-images/upload.ts`: sign → XHR `PUT` of the raw
  file to the signed URL (real progress; content-type set explicitly so
  HEIC passes the bucket's MIME list) → finalize. If the PUT landed but
  finalize failed, Retry re-runs finalize only. A file the server refuses
  (type / size / too small) shows its message without Retry.
- **LOT EDIT / combined.** Every photo action saves at once, on its own,
  toast "Photo saved", list refreshed, drawer stays open. Hide / show goes
  through `setSealedHideStockAction` → `setHideStock` (the lot update path
  for a lot, by unit id for a lot-less unit). None of it is form state, so
  the discard prompt never counts it. A lot-less standalone unit (product
  fields read-only) can still change its photo.
- **ADD.** The chosen file is held locally (preview, YOUR PHOTO) and counts
  as unsaved for the discard prompt. Typing a name whose key matches a
  loaded product shows that product's image read-only (no Remove / hide).
  On Save the units are created first, then the file uploads to the new
  name's key. If it fails the units stay: toast "Units added. Photo didn't
  upload." and the same drawer turns into LOT EDIT for the new lot, scrolled
  to the photo block with the error and Retry focused.
- **UNIT EDIT.** A display-only 40×40 left of the lot summary; changes go
  through "Edit lot ›".

## UI still needed

- Sell N from a lot as one sale (`sellSealedLotAction` exists; no button).
- ~~Add / edit form~~: built (above). ~~Sealed tab~~ and ~~dashboard totals~~:
  built (TE-19).

## Apply order

028 goes after 027, which is applied in prod. 026 stays unapplied and
untouched. 028 is not applied; it waits for Johnny's go-ahead. See
`docs/schema-migrations.md`.

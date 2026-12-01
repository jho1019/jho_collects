# Comps history

Dated market valuations of cards Johnny **owns**. Schema in
`schema/031_comps_history.sql`. Applied in prod on 2026-11-28 as
`031_comps_history` (20261128152523).

Bowser Jr. (the strategist agent, writing through the Supabase connector)
records a valuation here, and a weekly routine reads `comps_latest` to find
cards that moved 15% or more.

## Not the `comps` table

`comps` (017) already exists, and it is something else: sold-price
observations for cards on the **buying list** (`buying_list_id`, `price`,
`observed_on`), read by `buying_targets`. It is untouched.
`comps_history` is keyed by `card_id`, a card in inventory.

## Columns

| Column | Meaning |
|---|---|
| `id` | Row id. Never supplied. |
| `user_id` | Owner. Must equal the card's owner (composite FK). Defaults to `auth.uid()`, which is **null on the connector**, so Bowser must supply it. |
| `card_id` | The card being valued. Deleting the card deletes its history. |
| `comp_value` | Estimated market value, dollars. `>= 0`. `numeric(12,2)`, but anything that won't fit `cards.est_value` (`numeric(10,2)`, i.e. $100M or more) is rejected with SQLSTATE `22003`. Never truncated. |
| `window_days` | Days of sales the value covers (30, 90). `> 0`. |
| `n_sales` | Sales behind the value. `>= 0` (0 = a guide price with no sales). |
| `confidence` | `low`, `medium` or `high`. |
| `source` | `pricecharting`, `ebay_sold`, `cdp`, `manual`, `other`, `cardladder` (Card Ladder; added by 032, see below). |
| `source_urls` | Links backing the value. Optional. |
| `notes` | Free text. Optional. |
| `computed_on` | The Pacific day the value is for. Defaults to `current_date`, which is Pacific because the database timezone is America/Los_Angeles (023). |
| `created_at` / `updated_at` | When the row was first written and last changed. `updated_at` shows a same-day refresh. |

Like `cards.est_value`, a comp is never a cost. It does not feed COGS,
purchases or ending inventory.

## One snapshot per card, source and day

`unique (card_id, source, computed_on)`, named
`comps_history_card_source_day_uniq`. Writing the same card and source again
on the same day updates that row in place. A new day adds a row. A different
source on the same day adds a row.

### The upsert Bowser runs

```sql
insert into comps_history
  (user_id, card_id, source, computed_on, comp_value,
   window_days, n_sales, confidence, source_urls, notes)
values
  ('<owner-user-uuid>', <card_id>, 'pricecharting', current_date, 45.00,
   30, 12, 'medium', array['https://example.com/sold/1'], 'PSA 10, 30-day avg')
on conflict (card_id, source, computed_on) do update
  set comp_value  = excluded.comp_value,
      window_days = excluded.window_days,
      n_sales     = excluded.n_sales,
      confidence  = excluded.confidence,
      source_urls = excluded.source_urls,
      notes       = excluded.notes
  where comps_history.user_id = excluded.user_id
returning id, card_id, source, computed_on, comp_value;
```

- **`user_id` is required.** The connector has no JWT, so the default is
  null and the insert fails without it.
- The key columns (`card_id`, `source`, `computed_on`) and `id`, `user_id`,
  `created_at` are never updated. `updated_at` is set by a trigger.
- A wrong `user_id` for a new key fails the composite FK
  (`comps_history_card_owner_fk`). For an existing key, the `where` clause
  makes it update nothing and return **no row**. Treat an empty `returning`
  as an error.
- Bowser no longer writes `cards.est_value`, `est_value_source` or
  `est_valued_on` directly. He upserts here and the trigger copies the value.

## The 15% movers

`comps_latest` has one row per `(card_id, source)`: the newest snapshot,
`prev_value` / `prev_computed_on` from the snapshot before it, and
`pct_change = round((comp_value - prev_value) / prev_value * 100, 2)`.
`pct_change` is null when there is no earlier snapshot or `prev_value` is 0.
Sources are separate series: a pricecharting value is never compared with an
ebay_sold one.

```sql
select l.card_id, c.title, l.source, l.prev_computed_on, l.prev_value,
       l.computed_on, l.comp_value, l.pct_change
  from comps_latest l
  join cards c on c.id = l.card_id
 where l.user_id = '<owner-user-uuid>'
   and abs(l.pct_change) >= 15
 order by abs(l.pct_change) desc;
```

The `where l.user_id = …` is required on the connector (see below). Null
`pct_change` rows drop out by themselves.

## The trigger: copying onto the card

`comps_history_sync_card` runs AFTER INSERT and AFTER UPDATE OF `comp_value`,
`source`, `computed_on`, `card_id`. It is SECURITY INVOKER. For each row:

- If the card's `est_value_source` is `'manual'`, the card is left alone.
  The history row is still written.
- Otherwise `cards.est_value`, `est_value_source` and `est_valued_on` are set
  to the row's `comp_value`, `source` and `computed_on`. No other card column
  changes.
- **Last write wins.** If Bowser writes pricecharting and then ebay_sold for
  the same card on the same day, the card ends up with the ebay_sold value.
  The same goes for a backfill of an older `computed_on`: it still
  overwrites the card. Write the source you trust most last.
- Deleting a history row does not revert the card.
- `scripts/restore.py` sets `comps_history.sync_cards = 'off'` for its own
  transaction, so a disaster restore puts `cards.est_*` back exactly as
  backed up instead of replaying history over it. Nothing else should set it.

### Why this is in the database

- There will be several writers: Bowser on the connector, the weekly
  routine, and perhaps a later eBay sold-comps job. A rule kept by
  convention in one writer gets forgotten in the next.
- The connector runs as `postgres` and bypasses RLS. A note saying "don't
  overwrite manual" does not stop anything.
- This is the same kind of rule as `cards_pc_guard`. The database is the
  last line.

### Johnny's manual edits

The card editor (`web/lib/cardEdit.ts`) stamps `est_value_source = 'manual'`
and today's Pacific date when Johnny edits `est_value`. After that, no comps
write can move the card's value. The editor does not write `comps_history`.

To hand a card back to comps, change its `est_value_source` to something
other than `'manual'`, or clear the value in the editor (which clears all
three). The next upsert then fills it.

## The connector and RLS

The Supabase connector's `execute_sql`, which Bowser uses, runs as
`current_user = postgres` with `rolbypassrls = true` and no JWT:

- RLS does **not** apply. Every owner's rows are visible and writable.
- `auth.uid()` is null, so `default auth.uid()` gives null. Supply
  `user_id`.
- `comps_latest` deliberately has no `where user_id = auth.uid()`. On the
  connector that would make it empty. Connector queries filter
  `user_id = '<owner-user-uuid>'` themselves.

RLS still protects the signed-in web app. The policy `own_comps_history` is
`for all to authenticated using/with check (user_id = auth.uid())`, and
`comps_latest` is `security_invoker`, so the app only sees its own rows.
`anon` has nothing. `authenticated` has no TRUNCATE.

Bowser's standing rule (no deletes, no schema changes) is policy. This
migration does not enforce it.

## Integrity

- `cards_id_user_uniq unique (id, user_id)` is added to `cards`. It is always
  true (`id` is the primary key), so it changes no rows. It exists so
  `comps_history` can have the composite FK
  `(card_id, user_id) references cards (id, user_id) on delete cascade`. A
  typo can't attach a history row to card 55 under the wrong owner, which
  matters because the connector bypasses RLS.
- Index `comps_history_card_day (card_id, computed_on desc)`.

## Applying

Done: applied in prod on 2026-11-28 with `apply_migration`, name
**`031_comps_history`** (20261128152523), with the file contents verbatim.
It needs 027. 028/029 are applied but not required, and 026 (still
unapplied) is not required either. It does not depend on 030
(`030_ebay_listing_actions`, also applied, 20261128152519). Safe to run
twice. Verification queries are in `docs/schema-migrations.md`.

### 032: `cardladder` source (not applied)

`schema/032_comps_source_cardladder.sql` re-creates
`comps_history_source_check` with `cardladder` added, then moves the ten
Card Ladder collection values read on 2026-12-01 (ids 11–20, cards
104–113) from `source = 'other'` to `'cardladder'`. Those rows were written
as `other` only because the check did not allow `cardladder` yet; their
notes say so and are left as written. The sync trigger then copies
`cardladder` onto those cards' `est_value_source`, which is intended.

**Not applied.** Do not apply without Johnny's go-ahead. Name
**`032_comps_source_cardladder`**, file verbatim. Steps and verification
are in `docs/schema-migrations.md`. Once applied, write Card Ladder values
with `source = 'cardladder'`, not `other`.

`web/lib/tables.ts` (the CSV import/export page) does not list
`comps_history`. That page covers hand-maintained ledgers, and a CSV import
here would fire the card-copy trigger. `backup.py` dumps it anyway, and
`restore.py` restores it after `cards`.

## Open questions

1. ~~Apply 031 to prod after review?~~ Done 2026-11-28 (20261128152523).
2. Is last-write-wins across sources (and for backfills) acceptable, or should
   the trigger copy only a preferred source, or only a `computed_on` no older
   than the card's `est_valued_on`?
3. Should the card editor also write a `source = 'manual'` history row when
   Johnny edits `est_value`?
4. Is the source list right (`cdp` included)?

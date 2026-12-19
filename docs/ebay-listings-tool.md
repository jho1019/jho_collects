# eBay listings tool

An action queue for changing eBay listings in bulk (end, reprice, later
relist and create) where an agent proposes, Johnny approves, and only server
code ever talks to eBay. Phase 1 (this doc's first PR) builds the queue, a
read-only listing mirror and the agent routes. **Phase 1 has no code path
that changes anything on eBay.**

> **Nothing here has run against live eBay.** The listing sync uses
> GetMyeBaySelling and Inventory GETs that are still in
> [ebay-api.md, "Not yet verified"](ebay-api.md#not-yet-verified-against-live-ebay).
> The first real run is a dry run (`npm run ebay:listings-sync`, see
> [CLI](#cli)).

## Contents

1. [Goal, non-goals, who uses it](#1-goal-non-goals-who-uses-it)
2. [What exists today, and the gaps](#2-what-exists-today-and-the-gaps)
3. [Architecture and the interface for agents](#3-architecture-and-the-interface-for-agents)
4. [Data model and state machine](#4-data-model-and-state-machine)
5. [Approval flow](#5-approval-flow)
6. [PC guard](#6-pc-guard)
7. [Dry-run and preview modes](#7-dry-run-and-preview-modes)
8. [Rate limits and batching](#8-rate-limits-and-batching)
9. [Scheduled sold-order pull](#9-scheduled-sold-order-pull)
10. [Phased plan](#10-phased-plan)
11. [The first job: 133 takedowns](#11-the-first-job-133-takedowns)
12. [Open questions for Johnny](#12-open-questions-for-johnny)
13. [Creating listings from cards (create + publish)](#13-creating-listings-from-cards-create--publish)

## 1. Goal, non-goals, who uses it

**Goal.** Change many listings at once without anyone but Johnny deciding
what changes. Each change is a typed row with a reason, a preview of what
would be sent, an approval that points at Johnny's message, and an
append-only history.

**Non-goals (phase 1).** No eBay write of any kind: no end, revise, relist,
create, withdraw or publish. No executor. No approval UI. No ledger writes.
Nothing touches `transactions`, and the sold-order rule in
[DECISIONS](DECISIONS.md#the-ebay-api-sync-never-writes-ledger-cash-rows)
is unchanged.

| who | does | never |
|---|---|---|
| **Bowser Jr.** (strategist agent) | proposes actions, shows Johnny the batch in its chat, and after Johnny approves *there*, records the approval through the Supabase connector | holds eBay tokens or the service-role key; executes |
| **Johnny** | approves or rejects, in Bowser Jr.'s chat. His words are the only approval | |
| **Yoshi** (tracking agent) | reads outcomes (`GET /api/ebay/actions`, the batch view) | approves; executes |
| **Executor** (server code, phase 2) | the only thing that holds eBay tokens; runs `approved` rows only | runs anything not approved |
| **Toad** (engineer) | builds and operates it | approves |

## 2. What exists today, and the gaps

Verified against the repo (`web/lib/ebay-api/`, see
[ebay-api.md](ebay-api.md#architecture)):

| module | today |
|---|---|
| `trading.ts` | GetMyeBaySelling ActiveList (read), OAuth user token in `X-EBAY-API-IAF-TOKEN`. Now also asks for `IncludeWatchCount` and reports page completeness |
| `listings.ts` | merges Inventory + Trading listings; `GET /api/ebay/listings` |
| `price.ts`, `offers.ts` | audited reprice (`bulk_update_price_quantity`) and end (`withdraw` offer) — **Inventory-managed listings only** (need an `offer_id`) |
| `store.ts` | Supabase stores; `ebay_listings` upsert on `(environment, sku)` for the CDP import |
| `sync/` | sold-order sync (Fulfillment API) → `ebay_synced_orders`; never writes the ledger |
| `auth.ts`, `respond.ts` | `x-api-key` (fail closed, 503 when unset), JSON errors, `no-store` |

Production state (from Johnny's survey, not re-checked here): the account is
connected with `api_scope`, `sell.inventory`, `sell.account`,
`sell.fulfillment`. `ebay_listings`, `listing_events`, `price_changes`,
`ebay_config` and `ebay_synced_orders` are all **empty**; the sold-order
cron has never recorded a run; no fulfillment policy is configured. No user-
token call has been verified live.

**Legacy vs Inventory-managed listings.** The ~150 live listings were pushed
by Card Dealer Pro / Seller Hub. They are *legacy*: a 12-digit item id, no
offer, visible only through Trading GetMyeBaySelling. The existing
`/listings/{id}/end` and `/price` cannot touch them.

| listing kind | end | reprice |
|---|---|---|
| Inventory-managed (`offer_id`) | Inventory `POST /offer/{id}/withdraw` (built, audited) | `bulk_update_price_quantity` (built, audited) |
| legacy (item id only) | **Trading `EndItems`**, ≤10 items/call, `EndingReason=NotAvailable` (phase 2) | Trading `ReviseFixedPriceItem` (phase 2+, not designed in detail) |

Fallback for legacy, documented, **not built**: Inventory
`bulkMigrateListing` turns a legacy listing into an Inventory one, after
which withdraw works. It is a one-way change to how the listing is managed
and is not needed to end a listing.

**Scope and account gaps.**

- **`EndItems` with the OAuth token is unverified.** The repo already sends
  the OAuth user token as `X-EBAY-API-IAF-TOKEN` for GetMyeBaySelling.
  Whether eBay accepts the base `api_scope` token for `EndItems` is not
  known. The first live execution is **one item**, checked in Seller Hub,
  before any batch.
- **No views / traffic data.** Needs `sell.analytics.readonly` and a
  re-consent (`/api/ebay/oauth/start`). Watchers are available today through
  Trading `WatchCount` (now mirrored in `ebay_listings.watch_count`).
- **No fulfillment policy**, so create / relist stay blocked until one
  exists ([ebay-api.md](ebay-api.md#business-policies)).
- **GetMyeBaySelling has never run live**; its field names are in "Not yet
  verified" item 10.

## 3. Architecture and the interface for agents

```
 Bowser Jr. ──x-api-key──► POST /api/ebay/actions  (propose; preview; PC block; dedupe) ──┐
   │        ──x-api-key──► GET  /api/ebay/actions, GET /api/ebay/listings/synced          │
   │        ──x-api-key──► POST /api/ebay/listings/sync (dry_run=true default)            │
   │                                                                                      ▼
   │  Johnny says "approved" in Bowser Jr.'s chat                           listing_actions (030)
   │                                                                           │  triggers: status machine,
   └─Supabase connector──► UPDATE listing_actions SET status='approved' …  ────┤  PC guard, immutability
                                                                               │  → listing_action_events
 Yoshi ──x-api-key──► GET /api/ebay/actions?view=batches                       │     (append-only)
                                                                               ▼
 phase 2: Vercel Cron / manual ──CRON_SECRET / x-api-key──► executor route ──listing_action_claim()──►
          eBay (Trading EndItems / Inventory withdraw / bulk_update_price_quantity) ──listing_action_finish()
```

**One interface for agents: HTTPS routes under `/api/ebay/` with
`x-api-key`**, the pattern Yoshi already uses.

| purpose | call |
|---|---|
| read the mirror | `GET /api/ebay/listings/synced?status=published&limit=100&offset=0` — `ebay_listings` with the linked card (id, title, category, status) and any open action |
| refresh the mirror | `POST /api/ebay/listings/sync` — **dry run by default**; `?dry_run=false` writes `ebay_listings` only |
| propose | `POST /api/ebay/actions` — array body (≤200), validated, preview, PC block, dedupe, always `proposed`. Also accepted: a direct INSERT through the Supabase connector, equally guarded by the triggers but with **no preview** |
| status / outcomes | `GET /api/ebay/actions?status=&action=&batch_id=`, `GET /api/ebay/actions?view=batches`, or the `listing_action_batches` view through the connector |
| **approve** | Bowser Jr. runs a connector UPDATE ([section 5](#5-approval-flow)). **No route approves.** |
| execute | phase 2 only, server side, through `listing_action_claim()`. **No route in phase 1 executes.** |

Why this shape:

- **Agents hold neither the service-role key nor eBay tokens.** The
  `/api/ebay/*` tables are RLS-locked; the service-role key stays in Vercel
  ([DECISIONS](DECISIONS.md#the-service-role-key-exists-only-for-apiebay)).
  The connector Bowser Jr. uses for approvals has its own credentials,
  outside this repo and out of scope here.
- **Not a new MCP server / connector for eBay.** It would be a second place
  holding eBay tokens. The token refresh and Trading/Inventory code already
  live in the Next app.
- **Not an edge function.** Same reason: the eBay client, the token refresh
  and the tests are in `web/lib/ebay-api/`. A second runtime would duplicate
  them.
- **Direct table inserts are allowed but second-best**: the triggers guard
  them the same way, but they get no preview and no friendly per-item result.

### Examples

```bash
export KEY=...   # SHOTIME_API_KEY
export B=https://jho-collects.vercel.app/api/ebay

curl -X POST -H "x-api-key: $KEY" "$B/listings/sync"                 # dry run: counts + sample, no writes
curl -X POST -H "x-api-key: $KEY" "$B/listings/sync?dry_run=false"   # write ebay_listings

curl -X POST -H "x-api-key: $KEY" -H "x-actor: bowser" -H "content-type: application/json" \
  -d '{"batch_id": "5f0c…", "actions": [
        {"action": "end", "listing_id": "236259224022", "reason": "$1 box: take down"},
        {"action": "reprice", "sku": "204-19tvfb", "reason": "3 lower BINs", "params": {"new_price": "9.99"}}]}' \
  "$B/actions"
```
```json
{ "batch_id": "5f0c…", "environment": "production", "proposed_by": "bowser",
  "summary": { "received": 2, "created": 2, "duplicate": 0, "blocked_by_pc": 0, "invalid": 0 },
  "results": [
    { "index": 0, "status": "created", "id": 41,
      "preview": { "executes": false, "action": "end", "listing_kind": "legacy",
        "target": { "listing_id": "236259224022", "offer_id": null, "sku": null },
        "listing": { "title": "…", "price": "1.00", "source": "trading", "status": "published", "watch_count": 0 },
        "card": null, "card_match": "none", "pc": false,
        "ebay_call": "Trading API EndItems, up to 10 items per call, EndingReason=NotAvailable (phase 2; …)",
        "change": { "ending_reason": "NotAvailable" }, "flags": ["card_match_none"] } },
    { "index": 1, "status": "created", "id": 42, "preview": { "listing_kind": "inventory", "change": { "old_price": "1.25", "new_price": "9.99" }, "…": "…" } } ],
  "note": "Proposed only. Nothing was sent to eBay. …" }
```

Per-item `status`: `created` · `duplicate` (an open action exists, or the
same target twice in one request) · `blocked_by_pc` · `invalid` (with
`error.code`, e.g. `unknown_field`, `unsupported_action`, `invalid_price`).
An item carrying `status`, `approved_by` or `approval_ref` is **invalid**,
not honoured. Phase 1 accepts `end` and `reprice`; `relist` / `create` are
`unsupported_action` until phase 4. `params`: end
`{"ending_reason": "NotAvailable"}` (default; also `Incorrect`,
`LostOrBroken`, `OtherListingError`, `SellToHighBidder`, `Sold`); reprice
`{"new_price": "9.99"}` (> 0, ≤ 2 decimals).

### CLI

`web/scripts/ebay-listings-sync.mjs` (plain Node) calls the deployed sync
route. It holds no eBay or Supabase credential — only `SHOTIME_API_KEY`
from the environment, never printed — and prints **counts only**.

```bash
cd web
BASE_URL=https://jho-collects.vercel.app SHOTIME_API_KEY=… npm run ebay:listings-sync            # dry run
BASE_URL=https://jho-collects.vercel.app SHOTIME_API_KEY=… npm run ebay:listings-sync -- --apply # write the mirror
```

Exit 0 ok, 1 request failed, 2 usage / missing env.

## 4. Data model and state machine

`schema/030_ebay_listing_actions.sql`. Needs 024 and 027 only. It does not
depend on `029_inventory_locations.sql` (the card editor's migration, PR #48),
so 029 and 030 could be applied in either order. Both are applied in prod:
029 as 20261128110343, 030 as 20261128152519 (2026-11-28; see
`docs/schema-migrations.md`).

**`ebay_listings` (additions).** `source` (`inventory` | `trading` |
`both`), `quantity_available`, `listed_at`, `watch_count`, `last_seen_at`,
`url`, `currency`. `sku` is now nullable (legacy listings may have none).
New `unique (environment, listing_id)`: a full constraint, not the partial
index first sketched, because PostgREST `on_conflict` cannot target a
partial index; NULLs are distinct, so the meaning is the same. The 024
`unique (environment, sku)` stays, so the CDP import's
`upsert(onConflict: environment,sku)` is unchanged (it always sends a SKU).
`status` keeps its 024 meaning.

**`listing_actions`.**

| column | |
|---|---|
| `id`, `user_id`, `environment` | owner; `production` / `sandbox` |
| `action` | `end`, `reprice`, `relist`, `create` |
| `listing_id`, `offer_id`, `sku`, `card_id` | target (end/reprice/relist need one of the first three; create needs sku or card) |
| `params` | jsonb object ≤ 4 KB; reprice needs `new_price` > 0, ≤ 2 decimals |
| `reason` (1–500), `proposed_by` (1–64), `batch_id` (uuid, **required**) | |
| `status` | see below |
| `preview` | what the executor would do, computed at propose time without eBay |
| `approved_by` (only `'johnny'`), `approval_ref` (1–500), `approved_at` | |
| `decided_note`, `decided_at` | why rejected / cancelled / blocked |
| `executed_at`, `attempts`, `http_status`, `result`, `error` | executor only |

```
proposed ──► approved ──► executing ──► succeeded
   │            │             ├──────► failed
   │            │             └──────► blocked
   │            ├──► cancelled
   │            └──► blocked
   ├──► rejected
   └──► cancelled
```

Terminal: `rejected`, `cancelled`, `succeeded`, `failed`, `blocked`. They
never change. Enforced by `listing_actions_state_guard` for **every** role,
including the service role and the connector:

- INSERT only as `proposed`, with every approval and execution column empty.
- Payload columns (`action`, target, `params`, `reason`, `batch_id`,
  `user_id`, `environment`, `proposed_by`, `preview`) are immutable after
  insert, so nothing can be edited after approval and an approval can never
  be re-pointed at a different target or price. The one exception is
  `card_id → null` from the cards FK's `ON DELETE SET NULL`.
- `approved_by` / `approval_ref` / `approved_at` are set once, only on the
  move into `approved`, then immutable.
- `executing`, `succeeded`, `failed` (and `blocked` from `executing`) and the
  result columns need the executor flag, which only `listing_action_claim()`
  / `listing_action_finish()` set. A plain UPDATE is refused.
- Rows are never deleted.

**Idempotency.** One execution per action id. `listing_action_claim(id)` is
a compare-and-swap, `UPDATE … SET status = 'executing' WHERE id = $1 AND
status = 'approved' RETURNING *`: a retry or a concurrent run gets no row and
does nothing. `listing_action_finish()` records the sanitized eBay request /
response in `result` (never tokens; per-item results for a batched
`EndItems`). **A failed action is never auto-retried**; a human re-proposes.

**Dedupe.** At most one OPEN (`proposed` / `approved` / `executing`) action
per `(environment, action, coalesce(listing_id, offer_id, sku))` — a unique
partial index. The propose route fills `listing_id` from the mirror, so the
same listing named by SKU and by item id still collides.

**Audit.** `listing_action_events`: one row per status change, including the
insert as `proposed` — `old_status`, `new_status`, `approved_by`,
`approval_ref`, `db_role` (the writing role), `session_user_name` (the login
role: `authenticator` for PostgREST, `postgres` for the connector), `at`,
`note`. Written only by an AFTER trigger; UPDATE / DELETE / TRUNCATE are
blocked by trigger and revoked; nobody has INSERT; service role may SELECT.

**Batches.** `listing_action_batches` view: per `batch_id`, counts by status,
actions, proposers, first / last activity. What Bowser Jr. shows Johnny.

**RLS.** `authenticated`: SELECT own rows only (no INSERT / UPDATE / DELETE;
there is no UI). `anon`: nothing. `service_role`: full table DML, minus
TRUNCATE — the triggers are what constrain it.

## 5. Approval flow

**There is no approval UI. Approvals are made in Bowser Jr.'s chat.**

1. Bowser Jr. proposes a batch (`POST /api/ebay/actions`, one `batch_id`).
2. It shows Johnny the batch in its chat: the rollup
   (`GET /api/ebay/actions?view=batches&batch_id=…`) and the per-row
   previews (title, price, legacy/inventory, which eBay call, PC / unmatched
   flags).
3. Johnny approves (or rejects, or approves some) in that chat.
4. Bowser Jr. records it with the Supabase connector, quoting a reference to
   Johnny's approving message as `approval_ref`:

```sql
-- approve a whole batch (only rows still proposed)
update listing_actions
   set status = 'approved', approved_by = 'johnny',
       approval_ref = 'bowser-chat 2026-11-28 msg 1234: "yes, take all 133 down"'
 where batch_id = '5f0c…' and status = 'proposed';

-- approve some rows of it
update listing_actions
   set status = 'approved', approved_by = 'johnny', approval_ref = 'bowser-chat … msg 1240'
 where batch_id = '5f0c…' and status = 'proposed' and id in (41, 42, 57);

-- reject (decided_note required)
update listing_actions
   set status = 'rejected', decided_note = 'keep: it has 4 watchers'
 where id = 43 and status = 'proposed';

-- cancel (proposed or approved, before it runs)
update listing_actions set status = 'cancelled', decided_note = 'sold at the show'
 where id = 44 and status in ('proposed', 'approved');
```

PostgREST form of the batch approve:

```
PATCH /rest/v1/listing_actions?batch_id=eq.5f0c…&status=eq.proposed
{"status": "approved", "approved_by": "johnny", "approval_ref": "bowser-chat … msg 1234"}
```

The trigger refuses an approval without `approved_by = 'johnny'` (exact,
lower case) and a non-blank `approval_ref` ≤ 500 chars, and sets
`approved_at`. It also re-checks the PC rule (a card that moved to `pc`
since the proposal cannot be approved for reprice / relist / create). Every
UPDATE above has a WHERE clause, as `CLAUDE.md` requires.

**What the database can and cannot prove.** It cannot prove Johnny
approved anything: the connector is not Johnny's browser session, so
`auth.uid()` says nothing. The control is `approval_ref` pointing at his
message in the Bowser chat, plus the append-only audit log recording which
role wrote it and when. This guards against mistakes and casual misuse by
agents; it is **not** a hard security boundary. Anyone with raw SQL as a
privileged role can still call the executor functions, set the executor
flag themselves, or disable triggers. Mitigations: agents never get the
service-role key or eBay tokens; the executor runs only server-side; the
audit log shows every approval.

## 6. PC guard

`category = 'pc'` cards can never be the target of **create, relist or
reprice**. Enforced by `listing_actions_pc_guard` (BEFORE INSERT OR UPDATE of
`card_id`, `sku`, `listing_id`, `action`) through
`listing_action_pc_card()`, first hit wins:

1. `card_id` (must belong to the action's owner, for every action);
2. `cards.sku` = the action's SKU, same owner;
3. the `ebay_listings` link by `listing_id`, then `offer_id`, same owner.

SQLSTATE `23514`, message mentions personal collection. Payload is immutable,
so the insert-time check is the one that matters; approval re-checks it,
and **the phase-2 executor re-checks the card's category at run time**
before sending anything. The propose route blocks the same cases first, with
a friendly `blocked_by_pc` result.

**Decision to confirm: ending a pc card's listing is allowed.** Taking a PC
card off eBay protects it. The preview flags it (`pc: true`,
`pc_card_end_allowed`).

**Unresolvable card** (no card row — the bulk-box cards are untracked by
design) is allowed for end / reprice and flagged `card_match: "none"`.

The listing sync links pc cards in `ebay_listings.card_id` on purpose, so
the guard can see them through rule 3. Consumers that must skip pc still do
(the sold-order sync's card reads exclude pc; the existing reprice route
refuses a pc-linked offer).

## 7. Dry-run and preview modes

| where | default | what it does |
|---|---|---|
| `POST /listings/sync` | **dry run** | reads eBay (GETs only), plans, returns counts + a small sample; writes nothing. `dry_run=false` writes `ebay_listings` only |
| CLI | dry run | same route; `--apply` to write; prints counts only |
| `POST /actions` | always a preview | resolves against the mirror and cards, says which eBay call phase 2 would use; never calls eBay |
| executor (phase 2) | dry run | builds the exact eBay request (XML / JSON) and returns it without sending |

Sync safety rails: a published mirror row eBay no longer returns is marked
`ended` **only** when every page was read and the read was non-empty. Zero
active listings while the mirror has published ones returns
`ended_refused: "empty_fetch"` and marks nothing.

## 8. Rate limits and batching

eBay's published defaults, to be checked against the app's real limits in
the developer portal (Application Keys → API call limits) before phase 2:

- Trading API: about **5,000 calls/day** per application by default.
- `EndItems`: **≤10 items per call** → 133 items = 14 calls.
- `GetMyeBaySelling`: ≤200 items per page; the sync reads up to 25 pages
  (5,000 listings) and reports `complete: false` beyond that.
- Inventory API: per-method daily limits in the hundreds of thousands to
  millions; irrelevant at this scale. Bulk calls take ≤25 items.

Vercel functions have `maxDuration = 60` s, so the executor works in
chunks and is resumable: each run claims approved rows **oldest first**, up
to `EXECUTOR_MAX_PER_RUN` (**10** by default, hard max **25**;
`web/lib/ebay-api/listing-actions/limits.ts`), dry run by default. Rows not
reached stay `approved` for the next run. On **429** or an auth error the run
stops, leaves the rest approved and reports; a per-item eBay error fails that
item only. No automatic retry of a failed item.

## 9. Scheduled sold-order pull

Already exists: `vercel.json` runs `/api/ebay/cron/sync` daily (Fulfillment
API → `ebay_synced_orders`), and by design it **never writes ledger
transactions** (DECISIONS, "The eBay API sync never writes ledger cash
rows"): sale rows, fees and labels come only from the Seller Hub report
importer.

Bowser Jr.'s wish item 5, "pull sold orders into transactions", conflicts
with that rule. Proposal instead: surface `pending_ledger` / `needs_review`
lines from `GET /api/ebay/sync` in Bowser Jr.'s review queue, and keep the
report import as the only writer of sale rows. Open question below.

The cron is daily on Hobby (fires anywhere in the hour) and **has never
recorded a run** (`ebay_sync_state` is empty). Verify it first: a manual
`POST /api/ebay/sync` dry run, then check the Vercel cron log.

## 10. Phased plan

Estimates are focused engineer-hours.

| phase | scope | estimate | blocks on |
|---|---|---|---|
| **P1** (PR #50) | migration 030, read-only listing sync + routes, propose / list routes, CLI, tests, this doc | done; 030 applied in prod 2026-11-28 (20261128152519) | — |
| **P2** executor | executor route (CRON_SECRET / x-api-key), claim / finish; end via Trading `EndItems` (legacy) and withdraw (inventory); reprice via `bulk_update_price_quantity` (inventory); legacy reprice via `ReviseFixedPriceItem` noted, maybe later; executor dry run; widen `listing_events.action` CHECK and log there too; back-fill outcomes (`ebay_listings` → ended; `cards.status` listed → held for ended tracked cards) | 10–16 h | Johnny: go-ahead for **one** live `EndItems`, checked in Seller Hub, before any batch; whether runs may be cron-driven |
| **P3** approval hardening | only if Johnny wants a stronger gate than `approval_ref` (signed link, one-time code) | 4–10 h | Johnny's answer to Q1 |
| **P4** | relist / create (needs the new fulfillment policy and verified graded condition IDs), sold-order review queue for Bowser Jr., `sell.analytics.readonly` for views | 12–20 h | Johnny: shipping policy in Seller Hub; re-consent for analytics |

## 11. The first job: 133 takedowns

`/workspace/ebay_takedown_2026-11-28.csv` (outside the repo; **not
committed**, nor is any data from it). Columns `title, item_url, list_price,
est_value, recommendation, target_box, reason`. 151 rows: 133 `REMOVE`
(108 `$1` box, 24 `$3`, 1 `$6-20`), 16 `KEEP-FEEDBACK`, 2 `KEEP`. The item
id is the 12-digit number at the end of `item_url`; all 133 parse and are
distinct.

Flow:

1. Apply 030 (done 2026-11-28, 20261128152519); run the listing sync dry run, then `--apply`, so previews
   carry title / price / source.
2. A one-off local script (not committed with data) turns the REMOVE rows
   into **one** `POST /api/ebay/actions` call: `action: "end"`,
   `listing_id` from the URL, `reason` = `"<target_box> box: <reason>"`
   truncated to 500, one `batch_id`, `x-actor: bowser`.
3. Bowser Jr. shows Johnny the rollup and the flags (any pc link, any
   listing not in the mirror). Johnny approves in chat; Bowser Jr. records
   it with the batch UPDATE above.
4. Phase 2: one item first, live, checked in Seller Hub; then the rest in
   runs of 10 (14 `EndItems` calls).

## 12. Open questions for Johnny

1. **The database cannot prove you approved something.** The control is the
   `approval_ref` pointing at your message in the Bowser chat plus the
   append-only audit log. Is that enough, or do you want a stronger gate
   (e.g. you tap approve in a link, or a one-time code you type)?
2. **Should the executor be allowed to run on a cron once rows are approved,
   or only when someone triggers a run?**
3. Ending a **pc** card's listing is allowed (protective). Yes / no?
4. Sold orders: keep the report import as the only writer of sale rows and
   surface `pending_ledger` / `needs_review` to Bowser Jr. instead of
   writing transactions? Yes / no.
5. ~~Go-ahead to apply migration 030?~~ Yes; applied 2026-11-28 (20261128152519).
6. Phase 2's first live call: one `EndItems` for one $1 listing, you check
   Seller Hub, then the batch. OK?
7. Re-consent for `sell.analytics.readonly` (views) now, or later?

## 13. Creating listings from cards (create + publish)

Needs schema/033 (card photos) and **035** (`publish`, create price check,
`listing_events` create/publish, `ebay_listing_images`). Neither is applied
in prod yet. Code: `web/lib/ebay-api/card-listing/builder.ts` (pure
card -> payloads), `listing-actions/propose.ts` (proposals),
`listing-actions/create-executor.ts` (executor), CLI
`web/scripts/ebay-listing-execute.ts`.

1. **Propose.** Bowser Jr. sends
   `POST /api/ebay/actions {"actions": [{"action": "create", "card_id": 113, "reason": "...", "params": {"price": "12.50"}}]}`.
   `card_id` only (no listing id, offer id or SKU). `params.price` is required
   and is the only price ever listed: `est_value` / `list_price` are never
   read. Ungraded cards also need `params.card_condition` (never defaulted).
   Optional `params.fulfillment_policy_id` picks the shipping policy for this
   listing (otherwise env / `ebay_config`, as before; never auto-picked). Rule
   approved Dec 15: raw and <= $20 -> `281678430016` "Raw - Envelope"; graded
   or > $20 -> `281678431016` "Slabs - Tracked". The preview shows the rule's
   suggestion as a warning when it differs, and Raw - Envelope on a graded or
   > $20 card is a `fulfillment_policy_mismatch` that blocks execution. The
   override is in the payload hash (offer policy ids), so the executor sends
   exactly the approved policy.
   pc cards are blocked; one open create per card. The result has
   `preview.create` (title, aspects, condition, policies, photo count, the
   exact payloads) and **`preview_text`**, which Bowser Jr. pastes into chat.
   `cards.sku` is **not** written: if it is null the preview shows
   `card-<id>` labelled "generated", and it is saved only when the create
   executes. Card-data problems (no sport, unmappable grade) make the item
   `invalid` (`card_not_listable`); missing policies or a missing front photo
   are listed under "Blocks execution" but the proposal is still made.
2. **Approve.** Unchanged: status `approved`, `approved_by = 'johnny'`,
   `approval_ref` = Johnny's message.
3. **Execute (unpublished).** `npx tsx scripts/ebay-listing-execute.ts --action-id N`
   is a **dry run** (default): reads the DB, makes no eBay call and no write,
   works on a proposed row and labels its approval, and prints the exact
   payloads (image URLs are placeholders) plus the bucket paths it would
   upload. `npm run ebay:execute -- --action-id N --execute` is the real run:
   it refuses unless approved by johnny with a ref, and refuses before
   claiming if the listing can't be built (for example missing policy ids,
   which come only from env / `ebay_config` and are never auto-picked). It
   then claims the row, sets `cards.sku` (only while it is null), uploads front
   and back through the Media API `createImageFromFile` (bytes from the
   private bucket; the URLs are remembered in `ebay_listing_images` by
   sha256), `PUT`s the inventory item, looks up offers by SKU and reuses one if
   it exists, otherwise `POST`s one. Then it **stops**: the offer stays
   unpublished. It records `ebay_listings` (unpublished), `listing_events`
   (create) and finishes the row with `{sku, offer_id, image_urls}`. Re-running
   a succeeded create sends nothing. A run that died leaves the row
   `executing`; `--resume` continues it.
4. **Johnny checks the offer in Seller Hub.**
5. **Publish** is a separate action: propose `{"action": "publish", "card_id": N}`,
   which needs **its own** approval, with an `approval_ref` different from
   the create's. The executor refuses a publish with no succeeded create, no
   approval, or a reused ref. It calls `POST /offer/{offerId}/publish`, marks
   `ebay_listings` published and the card `listed` (ebay, list price,
   listed on), and logs `listing_events` (publish).

**Stale approvals.** At proposal time the create stores
`params.payload_hash` (`web/lib/ebay-api/card-listing/hash.ts`): SHA-256 of
canonical JSON (keys sorted) over the inventory item and offer payloads
**without** `product.imageUrls` (placeholders until upload), **plus** the
front/back photo content sha256s from `card_primary_images`. `preview_text`
ends with `Approval: payload sha256:<12 hex>`. params is immutable after
insert (030), so the hash is exactly what was approved. Both executors rebuild
from the current card, photos, price and policies with the same function:
a missing or different hash makes a real run refuse with
`refused_code: "stale_approval"` (cancel and propose again), and a dry run
reports `approval_hash: {approved, current, stale}` instead. Publish checks
the create's approved hash against the current card too, so a card edited
after its create can't go live unreviewed. The hash is always computed, even
when the build has errors. A policy that was missing at proposal time hashes
as absent, so configuring it later makes the approval stale **on purpose**:
Johnny approved a listing without that policy. A changed photo is stale. A
re-upload of the same bytes is not. Creates proposed before this change have
no hash and must be re-proposed.

The Media API host, part name and response shape
(`apim.ebay.com/commerce/media/v1_beta/image/create_image_from_file`) are
from eBay's docs and haven't been checked against a live call yet.

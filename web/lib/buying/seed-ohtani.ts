// Ohtani PC buying-list seed — pure data + planner. No I/O, no Supabase.
//
// The 17 Active rows of Johnny's Notion Buy List for the 2018 Shohei Ohtani
// rookie checklist (PriceCharting comps of 2026-12-25), and a planner that
// turns them into writes against `buying_list` / `comps` given what is
// already there. scripts/seed-buying-ohtani.ts does the reads and writes;
// everything that decides WHAT to write lives here so it can be unit-tested.
//
// Needs schema/036_buying_comp_history.sql for buying_list.notion_page_id and
// comps.max_buy_price / source_url.
//
// Rules:
// - An existing row is matched first by notion_page_id, else by attributes
//   (matchExisting). A matched `hunting` row gets ONLY notion_page_id and
//   max_price written; title, image_path, notes, comps etc. are never in the
//   update payload. A matched non-hunting row is reported and skipped.
// - Unmatched targets are inserted as purpose 'pc', status 'hunting', with
//   max_price = Notion max buy (70% of comp) and an explicit user_id (the
//   service-role client has no auth.uid(), which buying_list.user_id and
//   comps.user_id default to).
// - One baseline comp per target: source 'pricecharting', observed_on
//   2026-12-25. If that (item, source, day) comp exists it is updated by id
//   (or reported unchanged), never duplicated — 036's
//   comps_item_source_day_uniq (where source = 'pricecharting') would refuse
//   a duplicate anyway.
// - Ambiguous attribute matches are skipped (no write) and reported.
//
// Idempotent: after an execute, every target matches by notion_page_id and
// every comp exists, so a second plan has 0 inserts and only "unchanged".

export type NotionPriority = "High" | "Medium" | "Low";

export type NotionOhtaniTarget = {
  notion_page_id: string;
  title: string;
  player: string;
  year: number;
  set_name: string;
  card_number: string;
  /** "Base" means no parallel. */
  parallel: string;
  /** "PSA 10", "PSA 9", "Raw". */
  grade: string;
  priority: NotionPriority;
  /** PriceCharting value for the grade, dollars. */
  comp: number;
  /** Notion "Max Buy": 70% of comp, all-in. */
  max_buy: number;
  comp_source: string;
  comp_date: string;
  notes: string;
};

/** The comp date every baseline comp is recorded on. */
export const BASELINE_OBSERVED_ON = "2026-12-25";
export const BASELINE_COMP_SOURCE = "pricecharting";
export const OHTANI_PLAYER = "Shohei Ohtani";

/**
 * Notion priority -> buying_list.priority (smallint). The buying page sorts
 * priority ascending, nulls last, so 1 is the most important.
 */
export const PRIORITY_RANK: Readonly<Record<NotionPriority, number>> = {
  High: 1,
  Medium: 2,
  Low: 3,
};

export function priorityRank(p: string | null | undefined): number | null {
  if (p == null) return null;
  const key = (Object.keys(PRIORITY_RANK) as NotionPriority[]).find(
    (k) => k.toLowerCase() === p.trim().toLowerCase(),
  );
  return key ? PRIORITY_RANK[key] : null;
}

// --------------------------------------------------------------- normalizers

export type ParsedGrade = { grader: string | null; grade_min: number | null };

/** "PSA 10" -> { grader: "PSA", grade_min: 10 }; "Raw"/"raw"/"" -> nulls. */
export function parseGrade(grade: string | null | undefined): ParsedGrade {
  const s = (grade ?? "").trim();
  if (s === "" || s.toLowerCase() === "raw") return { grader: null, grade_min: null };
  const m = /^([A-Za-z]+)\s*([0-9]+(?:\.[0-9]+)?)$/.exec(s);
  if (!m) throw new Error(`Unrecognized grade: ${JSON.stringify(grade)}`);
  return { grader: m[1].toUpperCase(), grade_min: Number(m[2]) };
}

/**
 * Lowercase, strip a leading 4-digit year, keep only letters/digits/spaces,
 * collapse whitespace. "2018 Bowman's Best" -> "bowmans best".
 */
export function normalizeSet(s: string | null | undefined): string {
  return (s ?? "")
    .toLowerCase()
    .trim()
    .replace(/^\d{4}\b\s*/, "")
    .replace(/[^a-z0-9 ]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The leading 4-digit year of a set name, if any. "2018 Topps Chrome" -> 2018. */
export function setYear(s: string | null | undefined): number | null {
  const m = /^\s*(\d{4})\b/.exec(s ?? "");
  return m ? Number(m[1]) : null;
}

/** Strip a leading '#', uppercase, trim. "#hmt1" -> "HMT1". */
export function normalizeCardNumber(s: string | null | undefined): string {
  return (s ?? "").trim().replace(/^#\s*/, "").trim().toUpperCase();
}

/** null / "" / "base" -> null, else lowercase trimmed. */
export function normalizeParallel(s: string | null | undefined): string | null {
  const t = (s ?? "").trim().toLowerCase();
  return t === "" || t === "base" ? null : t;
}

/** Equal, or one is a word-boundary prefix of the other. */
export function setsCompatible(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeSet(a);
  const y = normalizeSet(b);
  if (x === "" || y === "") return false;
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
}

function toNum(v: number | string | null | undefined): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function cents(v: number | string | null | undefined): number | null {
  const n = toNum(v);
  return n == null ? null : Math.round(n * 100);
}

function sameMoney(a: number | string | null | undefined, b: number | string | null | undefined): boolean {
  return cents(a) === cents(b);
}

// ------------------------------------------------------------------ matching

export type ExistingBuyingRow = {
  id: number;
  title: string;
  /** Absent / null before migration 036. */
  notion_page_id?: string | null;
  player?: string | null;
  year?: number | null;
  user_id?: string | null;
  set_name: string | null;
  card_number: string | null;
  parallel: string | null;
  grader: string | null;
  grade_min: number | string | null;
  status: string;
  purpose: string;
  max_price: number | string | null;
  image_path: string | null;
};

export type ExistingComp = {
  id: number;
  buying_list_id: number;
  source: string | null;
  observed_on: string;
  price?: number | string | null;
  /** Absent before migration 036. */
  max_buy_price?: number | string | null;
  source_url?: string | null;
  notes?: string | null;
};

export type MatchResult =
  | { kind: "matched"; row: ExistingBuyingRow; matchedBy: "notion_page_id" | "attributes" }
  | { kind: "ambiguous"; candidates: ExistingBuyingRow[] }
  | { kind: "none" };

function mentionsOhtani(row: ExistingBuyingRow): boolean {
  return /ohtani/i.test(row.title ?? "") || (row.player ?? "").trim().toLowerCase() === OHTANI_PLAYER.toLowerCase();
}

/** Attribute match, ignoring notion_page_id. Exported for tests. */
export function attributesMatch(target: NotionOhtaniTarget, row: ExistingBuyingRow): boolean {
  if (!mentionsOhtani(row)) return false;
  if (normalizeCardNumber(row.card_number) !== normalizeCardNumber(target.card_number)) return false;
  const g = parseGrade(target.grade);
  if ((row.grader ?? "").trim().toUpperCase() !== (g.grader ?? "")) return false;
  if (toNum(row.grade_min) !== g.grade_min) return false;
  if (normalizeParallel(row.parallel) !== normalizeParallel(target.parallel)) return false;
  const y = setYear(row.set_name) ?? row.year ?? null;
  if (y != null && y !== target.year) return false;
  return setsCompatible(row.set_name, target.set_name);
}

/**
 * 1) exact notion_page_id; 2) attribute match among rows with no
 * notion_page_id. Several attribute candidates: the one whose normalized set
 * equals the target's wins; still more than one -> ambiguous.
 */
export function matchExisting(target: NotionOhtaniTarget, existing: readonly ExistingBuyingRow[]): MatchResult {
  const byId = existing.find((r) => r.notion_page_id != null && r.notion_page_id === target.notion_page_id);
  if (byId) return { kind: "matched", row: byId, matchedBy: "notion_page_id" };

  const candidates = existing.filter((r) => (r.notion_page_id ?? null) === null && attributesMatch(target, r));
  if (candidates.length === 0) return { kind: "none" };
  if (candidates.length === 1) return { kind: "matched", row: candidates[0], matchedBy: "attributes" };

  const exact = candidates.filter((r) => normalizeSet(r.set_name) === normalizeSet(target.set_name));
  if (exact.length === 1) return { kind: "matched", row: exact[0], matchedBy: "attributes" };
  return { kind: "ambiguous", candidates: exact.length > 1 ? exact : candidates };
}

// ------------------------------------------------------------------ planning

export type BuyingUpdate = {
  id: number;
  /** Existing title, for the report only; never written. */
  title: string;
  matchedBy: "notion_page_id" | "attributes";
  notion_page_id: string;
  max_price: number;
  old_notion_page_id: string | null;
  old_max_price: number | null;
  /** True when both written columns already hold these values. */
  unchanged: boolean;
};

export type BuyingInsertRow = {
  user_id: string;
  title: string;
  player: string;
  year: number;
  set_name: string;
  card_number: string;
  parallel: string | null;
  grader: string | null;
  grade_min: number | null;
  purpose: "pc";
  status: "hunting";
  max_price: number;
  priority: number | null;
  notes: string;
  notion_page_id: string;
};

export type BaselineCompRow = {
  user_id: string;
  source: typeof BASELINE_COMP_SOURCE;
  price: number;
  max_buy_price: number;
  source_url: string;
  observed_on: string;
  notes: string;
};

export type PlannedComp = {
  notion_page_id: string;
  title: string;
  /** null when the buying_list row is one of this plan's inserts. */
  buying_list_id: number | null;
  action: "insert" | "update" | "unchanged";
  existing_comp_id?: number;
  row: BaselineCompRow;
};

export type SkippedTarget = { notion_page_id: string; title: string; reason: string };

export type SeedPlan = {
  updates: BuyingUpdate[];
  inserts: BuyingInsertRow[];
  comps: PlannedComp[];
  skipped: SkippedTarget[];
};

export type SeedPlanOptions = {
  userId: string;
  /** Defaults to OHTANI_PC_TARGETS. */
  targets?: readonly NotionOhtaniTarget[];
};

/** Baseline comp notes: the Notion row's Notes, verbatim. */
export function baselineCompNotes(t: NotionOhtaniTarget): string {
  return t.notes;
}

function compRow(t: NotionOhtaniTarget, userId: string): BaselineCompRow {
  return {
    user_id: userId,
    source: BASELINE_COMP_SOURCE,
    price: t.comp,
    max_buy_price: t.max_buy,
    source_url: t.comp_source,
    observed_on: BASELINE_OBSERVED_ON,
    notes: baselineCompNotes(t),
  };
}

function planComp(
  t: NotionOhtaniTarget,
  buyingListId: number | null,
  existingComps: readonly ExistingComp[],
  userId: string,
): PlannedComp {
  const row = compRow(t, userId);
  const hit =
    buyingListId == null
      ? undefined
      : existingComps
          .filter(
            (c) =>
              c.buying_list_id === buyingListId &&
              c.source === BASELINE_COMP_SOURCE &&
              String(c.observed_on).slice(0, 10) === BASELINE_OBSERVED_ON,
          )
          .sort((a, b) => a.id - b.id)[0];
  if (!hit) return { notion_page_id: t.notion_page_id, title: t.title, buying_list_id: buyingListId, action: "insert", row };
  const same =
    sameMoney(hit.price, row.price) &&
    sameMoney(hit.max_buy_price, row.max_buy_price) &&
    (hit.source_url ?? null) === row.source_url &&
    (hit.notes ?? null) === row.notes;
  return {
    notion_page_id: t.notion_page_id,
    title: t.title,
    buying_list_id: buyingListId,
    action: same ? "unchanged" : "update",
    existing_comp_id: hit.id,
    row,
  };
}

/** The payload a comp update writes (by id). user_id/source/observed_on stay. */
export function compUpdatePayload(row: BaselineCompRow): Pick<BaselineCompRow, "price" | "max_buy_price" | "source_url" | "notes"> {
  return { price: row.price, max_buy_price: row.max_buy_price, source_url: row.source_url, notes: row.notes };
}

/** The payload a buying_list update writes (by id). Nothing else, ever. */
export function buyingUpdatePayload(u: BuyingUpdate): { notion_page_id: string; max_price: number } {
  return { notion_page_id: u.notion_page_id, max_price: u.max_price };
}

export function buildSeedPlan(
  existing: readonly ExistingBuyingRow[],
  existingComps: readonly ExistingComp[],
  opts: SeedPlanOptions,
): SeedPlan {
  if (!opts.userId) throw new Error("buildSeedPlan: opts.userId is required (service role has no auth.uid())");
  const targets = opts.targets ?? OHTANI_PC_TARGETS;
  const plan: SeedPlan = { updates: [], inserts: [], comps: [], skipped: [] };
  const claimed = new Map<number, string>(); // buying_list id -> notion_page_id

  for (const t of targets) {
    const m = matchExisting(t, existing);
    const skip = (reason: string) => plan.skipped.push({ notion_page_id: t.notion_page_id, title: t.title, reason });

    if (m.kind === "ambiguous") {
      skip(`ambiguous: matches buying_list ids ${m.candidates.map((c) => c.id).join(", ")}`);
      continue;
    }

    if (m.kind === "none") {
      const g = parseGrade(t.grade);
      plan.inserts.push({
        user_id: opts.userId,
        title: t.title,
        player: t.player,
        year: t.year,
        set_name: t.set_name,
        card_number: t.card_number,
        parallel: normalizeParallel(t.parallel) === null ? null : t.parallel,
        grader: g.grader,
        grade_min: g.grade_min,
        purpose: "pc",
        status: "hunting",
        max_price: t.max_buy,
        priority: priorityRank(t.priority),
        notes: t.notes,
        notion_page_id: t.notion_page_id,
      });
      plan.comps.push(planComp(t, null, existingComps, opts.userId));
      continue;
    }

    const row = m.row;
    const prior = claimed.get(row.id);
    if (prior !== undefined) {
      skip(`buying_list id ${row.id} already matched by Notion page ${prior}`);
      continue;
    }
    if (row.status !== "hunting") {
      skip(`matched buying_list id ${row.id} (${m.matchedBy}) with status '${row.status}'; only hunting rows are updated`);
      continue;
    }
    if (row.user_id != null && row.user_id !== opts.userId) {
      skip(`matched buying_list id ${row.id} belongs to a different user_id`);
      continue;
    }
    claimed.set(row.id, t.notion_page_id);
    const oldNotion = row.notion_page_id ?? null;
    const oldMax = toNum(row.max_price);
    plan.updates.push({
      id: row.id,
      title: row.title,
      matchedBy: m.matchedBy,
      notion_page_id: t.notion_page_id,
      max_price: t.max_buy,
      old_notion_page_id: oldNotion,
      old_max_price: oldMax,
      unchanged: oldNotion === t.notion_page_id && sameMoney(oldMax, t.max_buy),
    });
    plan.comps.push(planComp(t, row.id, existingComps, opts.userId));
  }
  return plan;
}

export type SeedPlanSummary = {
  updates: number;
  updatesUnchanged: number;
  inserts: number;
  compInserts: number;
  compUpdates: number;
  compUnchanged: number;
  skipped: number;
};

export function summarizePlan(plan: SeedPlan): SeedPlanSummary {
  return {
    updates: plan.updates.filter((u) => !u.unchanged).length,
    updatesUnchanged: plan.updates.filter((u) => u.unchanged).length,
    inserts: plan.inserts.length,
    compInserts: plan.comps.filter((c) => c.action === "insert").length,
    compUpdates: plan.comps.filter((c) => c.action === "update").length,
    compUnchanged: plan.comps.filter((c) => c.action === "unchanged").length,
    skipped: plan.skipped.length,
  };
}

/** Human-readable plan, for the CLI. Contains no keys, URLs of the DB, or PII. */
export function formatPlan(plan: SeedPlan): string {
  const money = (n: number | null) => (n == null ? "null" : n.toFixed(2));
  const s = summarizePlan(plan);
  const out: string[] = [];
  out.push(`Matched existing rows (${plan.updates.length}):`);
  for (const u of plan.updates) {
    out.push(
      `  id ${u.id} [${u.matchedBy}] ${u.title}\n      max_price ${money(u.old_max_price)} -> ${money(u.max_price)}` +
        `, notion_page_id ${u.old_notion_page_id ?? "null"} -> ${u.notion_page_id}${u.unchanged ? "  (unchanged)" : ""}`,
    );
  }
  out.push(`New rows to insert (${plan.inserts.length}):`);
  for (const r of plan.inserts) out.push(`  ${r.title}  max_price ${money(r.max_price)}`);
  out.push(`Baseline comps (${plan.comps.length}), ${BASELINE_COMP_SOURCE} ${BASELINE_OBSERVED_ON}:`);
  for (const c of plan.comps) {
    const where = c.buying_list_id == null ? "new row" : `id ${c.buying_list_id}`;
    const ref = c.existing_comp_id != null ? ` comp ${c.existing_comp_id}` : "";
    out.push(`  ${c.action.padEnd(9)} ${where}${ref}: ${c.title}  ${money(c.row.price)} (max then ${money(c.row.max_buy_price)})`);
  }
  out.push(`Skipped (${plan.skipped.length}):`);
  for (const k of plan.skipped) out.push(`  ${k.title}: ${k.reason}`);
  out.push(
    `Summary: ${s.updates} updates (${s.updatesUnchanged} unchanged), ${s.inserts} inserts, ` +
      `comps ${s.compInserts} insert / ${s.compUpdates} update / ${s.compUnchanged} unchanged, ${s.skipped} skipped`,
  );
  return out.join("\n");
}

// ------------------------------------------------------------------- fixture

/**
 * The 5 Ohtani hunting rows in prod as read (read-only) on 2026-12-25, before
 * 036. All had max_price null and an image set (paths here are placeholders);
 * user_id omitted. Against these the plan must be: updates 11, 13, 14
 * (attributes); 12 and 15 untouched (15 must NOT match Bowman's Best #1 PSA 9);
 * 14 inserts; 17 comp inserts; 0 skipped.
 */
export const PROD_OHTANI_ROWS_2026_12_25: readonly ExistingBuyingRow[] = [
  {
    id: 11,
    title: "2018 Topps Heritage Shohei Ohtani Rookie RC #600 PSA 9",
    set_name: "2018 Topps Heritage",
    card_number: "600",
    parallel: null,
    grader: "PSA",
    grade_min: 9,
    status: "hunting",
    purpose: "pc",
    max_price: null,
    image_path: "fixture/buying/11.jpg",
  },
  {
    id: 12,
    title: "2018 TOPPS CHROME FRESHMAN FLASH #FF-1 SHOHEI OHTANI ROOKIE RC PSA 9",
    set_name: "2018 Topps Chrome",
    card_number: "FF-1",
    parallel: null,
    grader: "PSA",
    grade_min: 9,
    status: "hunting",
    purpose: "pc",
    max_price: null,
    image_path: "fixture/buying/12.jpg",
  },
  {
    id: 13,
    title: "2018 Topps Chrome Shohei Ohtani #150 Rookie Card PSA 9 MINT",
    set_name: "2018 Topps Chrome",
    card_number: "150",
    parallel: null,
    grader: "PSA",
    grade_min: 9,
    status: "hunting",
    purpose: "pc",
    max_price: null,
    image_path: "fixture/buying/13.jpg",
  },
  {
    id: 14,
    title: "2018 Topps Chrome Update Shohei Ohtani Rookie RC #HMT1 Angels PSA 10 GEM MINT",
    set_name: "2018 Topps Chrome Update",
    card_number: "HMT1",
    parallel: null,
    grader: "PSA",
    grade_min: 10,
    status: "hunting",
    purpose: "pc",
    max_price: null,
    image_path: "fixture/buying/14.jpg",
  },
  {
    id: 15,
    title: "2018 Bowman Chrome Shohei Ohtani Rookie RC #1 Angels PSA 9",
    set_name: "2018 Bowman Chrome",
    card_number: "1",
    parallel: null,
    grader: "PSA",
    grade_min: 9,
    status: "hunting",
    purpose: "pc",
    max_price: null,
    image_path: "fixture/buying/15.jpg",
  },
];

/** Notion page ids the fixture rows 11 / 13 / 14 must be matched to. */
export const PROD_FIXTURE_EXPECTED_UPDATES: Readonly<Record<number, string>> = {
  11: "42061714c73881b287c4fc6cb7be40cc", // Topps Heritage High Number #600 PSA 9
  13: "42061714c7388166a2a5c972119596b3", // Topps Chrome #150 PSA 9
  14: "44161714c738813d9946f0dd8e7c6088", // Topps Chrome Update #HMT1 PSA 10
};

// --------------------------------------------------------------------- data
// Copied programmatically from the Notion Buy List export (17 Active rows).

export const OHTANI_PC_TARGETS: readonly NotionOhtaniTarget[] = [
  {
    notion_page_id: "44161714c73881c2b1edd078736815bf",
    title: "Ohtani 2018 Bowman #49 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Bowman",
    card_number: "49",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 394.75,
    max_buy: 276,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-bowman/shohei-ohtani-49",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist. Johnny already owns 2018 Bowman #49 PSA 9 (Supabase card 8), so this is the PSA 10 upgrade. PriceCharting PSA 10 $394.75 on Dec 25, 2026 (3 sales/day; recent PSA 10 sales 12/25 $395, 12/24 $399.99, 12/24 $375). Max buy 70% = $276. (70% PC; up to 80% at shows for cash/bulk/EOD). Missing from Buy List before this audit.",
  },
  {
    notion_page_id: "44161714c738816c942bc7da8dceedad",
    title: "Ohtani 2018 Bowman Topps Holiday #TH-SO PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Holiday Bowman",
    card_number: "TH-SO",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 216.63,
    max_buy: 152,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-holiday-bowman/shohei-ohtani-th-so",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist; missing from Buy List before this audit. PriceCharting PSA 9 $216.63 on Dec 25, 2026 (1 sale/week; latest PSA 9 sale 11/28 $209 eBay). PSA 10 is $981 (12/25 sale $810), over the $500 cap, so target PSA 9. Max buy 70% = $152. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c738818fa754ec2ef3de5d15",
    title: "Ohtani 2018 Bowman's Best #1 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Bowman's Best",
    card_number: "1",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 418,
    max_buy: 293,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-bowman%27s-best/shohei-ohtani-1",
    comp_date: "2026-12-25",
    notes: "Ohtani Rookie Checklist. PSA 10 upgrade: Johnny owns a raw 2018 Bowman's Best Ohtani (Supabase card 18). PriceCharting PSA 10 $418.00 on Dec 25, 2026 (1 sale/day; recent PSA 10 sales 12/24 $420, 12/23 $435, 12/23 $393). Max buy 70% = $293. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c73881a88e1ddb0dd25239ca",
    title: "Ohtani 2018 Bowman's Best #1 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Bowman's Best",
    card_number: "1",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 196.39,
    max_buy: 137,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-bowman%27s-best/shohei-ohtani-1",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist (PSA 9). PriceCharting Grade 9 $196.39 on Dec 25, 2026 (2 sales/week; recent PSA 9 sales 12/22 $185, 12/22 $179.99, 12/10 $214.99). Johnny owns a raw copy (Supabase card 18); PSA 10 upgrade row added separately. Max buy 70% = $137. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c7388166a2a5c972119596b3",
    title: "Ohtani 2018 Topps Chrome #150 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Chrome",
    card_number: "150",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 418.5,
    max_buy: 293,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-chrome/shohei-ohtani-150",
    comp_date: "2026-12-25",
    notes: "PC Wantlist. PriceCharting Grade 9 $418.50 on Dec 25, 2026 (1 sale/day; recent PSA 9 sales 12/24 $380, 12/24 $432, 12/22 $480). PSA 10 is $850.12, over the $500 cap, so target PSA 9. Max buy 70% = $293. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c738813d9946f0dd8e7c6088",
    title: "Ohtani 2018 Topps Chrome Update #HMT1 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Chrome Update",
    card_number: "HMT1",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 600,
    max_buy: 420,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-chrome-update/shohei-ohtani-hmt1",
    comp_date: "2026-12-25",
    notes: "Ohtani Rookie Checklist. PSA 10 dip target approved by Johnny Dec 25, 2026. PriceCharting PSA 10 $600.00 on Dec 25, 2026 (1 sale/day; recent PSA 10 sales 12/23 $575, 12/22 $610, 12/20 $600). Market is above the $500 cap, so buy only on a dip at or under max buy. Max buy 70% = $420. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c73881a58229e353b914b534",
    title: "Ohtani 2018 Topps Chrome Update HMT1 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Chrome Update",
    card_number: "HMT1",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 200,
    max_buy: 140,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-chrome-update/shohei-ohtani-hmt1",
    comp_date: "2026-12-25",
    notes: "PC Wantlist. PriceCharting Grade 9 $200.00 on Dec 25, 2026 (1 sale/day; recent PSA 9 sales 12/22 $177.50, 12/22 $198.20, 12/21 $207.50). PSA 10 is $600 (recent sales $521-$725), above the $500 cap, so target PSA 9. Max buy 70% = $140. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c7388199aaced18121b5c6f7",
    title: "Ohtani 2018 Topps Factory Team Set A-17 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Team Set Los Angeles Angels",
    card_number: "A-17",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 201.47,
    max_buy: 141,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-team-set-los-angeles-angels/shohei-ohtani-a-17",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist. PriceCharting Grade 9 $201.47 on Dec 25, 2026 (1 sale/week; recent PSA 9 sales 12/24 $165, 12/12 $196.50, 11/14 $202.50). PSA 10 is ~$1,787, far over the $500 cap, so target PSA 9. Max buy 70% = $141. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c73881038a24ec7650e12740",
    title: "Ohtani 2018 Topps Heritage High Number #600 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Heritage High Number",
    card_number: "600",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 475,
    max_buy: 333,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-heritage/shohei-ohtani-600",
    comp_date: "2026-12-25",
    notes: "Ohtani Rookie Checklist, base High Number RC (not the Action Variation). PSA 10 upgrade target. PriceCharting PSA 10 $475.00 on Dec 25, 2026 (2 sales/day; recent PSA 10 sales 12/22 $427.30, 12/21 $455, 12/21 $465, 12/21 $535). Max buy 70% = $333. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c73881b287c4fc6cb7be40cc",
    title: "Ohtani 2018 Topps Heritage High Number #600 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Heritage High Number",
    card_number: "600",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 151.27,
    max_buy: 106,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-heritage/shohei-ohtani-600",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist. Base High Number RC, not the Action Variation. PriceCharting Grade 9 $151.27 on Dec 25, 2026 (2 sales/day; recent PSA 9 sales 12/25 $152.50, 12/25 $142.51, 12/24 $155). PSA 10 row added separately. Max buy 70% = $106. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c738817c96c4da3482b1f6b5",
    title: "Ohtani 2018 Topps Living Set #7 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Living Set",
    card_number: "7",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 650,
    max_buy: 455,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-living/shohei-ohtani-7",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist. PSA 10 dip target approved by Johnny Dec 25, 2026. PriceCharting PSA 10 $650.00 on Dec 25, 2026 (2 sales/week; recent PSA 10 sales 12/17 $650, 11/21 $615, 11/20 $518.50 Goldin). Market is above the $500 cap, so buy only on a dip at or under max buy. Max buy 70% = $455. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c73881758d2efaa7e29dc42c",
    title: "Ohtani 2018 Topps Living Set #7 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Living Set",
    card_number: "7",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 178.19,
    max_buy: 125,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-living/shohei-ohtani-7",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist. PriceCharting Grade 9 $178.19 on Dec 25, 2026 (3 sales/week; recent PSA 9 sales 12/24 $173, 12/21 $195.08, 12/15 $265). PSA 10 is $650, above the $500 cap, so target PSA 9. Max buy 70% = $125. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c738811d8e3becf726bcec43",
    title: "Ohtani 2018 Topps Opening Day #200 Blue Foil raw",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Opening Day",
    card_number: "200",
    parallel: "Blue Foil",
    grade: "Raw",
    priority: "Low",
    comp: 412.5,
    max_buy: 289,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-opening-day/shohei-ohtani-blue-foil-200",
    comp_date: "2026-12-25",
    notes: "Liquid parallel of checklist rookie Opening Day #200 (Blue Rainbow Foil). PriceCharting ungraded $412.50 on Dec 25, 2026 (1 sale/week). Recent raw sales: 12/23 $324.99, 12/23 $450, 11/30 $550, 11/19 $315, 11/03 $375. PSA 9 guide $543.67, over the $500 cap, so target raw. Max buy 70% = $289. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c738813fa3bed3e0d6b4b4fa",
    title: "Ohtani 2018 Topps Opening Day #200 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Opening Day",
    card_number: "200",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 222.5,
    max_buy: 156,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-opening-day/shohei-ohtani-200",
    comp_date: "2026-12-25",
    notes: "Ohtani Rookie Checklist, base card. PSA 10 upgrade target. PriceCharting PSA 10 $222.50 on Dec 25, 2026 (1 sale/day; recent PSA 10 sales 12/25 $265, 12/23 $272.99, 12/21 $217.50, 12/18 $222.50). Max buy 70% = $156. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c73881ba843ac9402e6c5dfd",
    title: "Ohtani 2018 Topps Opening Day #200 PSA 9",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Opening Day",
    card_number: "200",
    parallel: "Base",
    grade: "PSA 9",
    priority: "Low",
    comp: 87.72,
    max_buy: 61,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-opening-day/shohei-ohtani-200",
    comp_date: "2026-12-25",
    notes: "From the Ohtani Rookie Checklist. Base card, not the Blue Foil or Purple parallel. PriceCharting Grade 9 $87.72 on Dec 25, 2026 (3 sales/week; recent PSA 9 sales 12/23 $99.95, 12/14 $82, 12/14 $76). PSA 10 row added separately. Max buy 70% = $61. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "44161714c73881f2a5a6f58cfe71f729",
    title: "Ohtani 2018 Topps Update #US1 Rainbow Foil raw",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Update",
    card_number: "US1",
    parallel: "Rainbow Foil",
    grade: "Raw",
    priority: "Low",
    comp: 412.22,
    max_buy: 289,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-update/shohei-ohtani-rainbow-foil-us1",
    comp_date: "2026-12-25",
    notes: "Liquid parallel of checklist rookie US1. PriceCharting ungraded $412.22 on Dec 25, 2026 (2 sales/month). Recent raw sales: 11/14 $865, 10/20 $330, 10/12 $385, 10/08 $269.98, 10/02 $399.99; market is volatile, so stick to max buy. PSA 9 is ~$630-$676, over the $500 cap, so target raw. Max buy 70% = $289. (70% PC; up to 80% at shows for cash/bulk/EOD).",
  },
  {
    notion_page_id: "42061714c73881dc9776e2402ccd466e",
    title: "Ohtani 2018 Topps Update US1 PSA 10",
    player: "Shohei Ohtani",
    year: 2018,
    set_name: "Topps Update",
    card_number: "US1",
    parallel: "Base",
    grade: "PSA 10",
    priority: "Low",
    comp: 367.62,
    max_buy: 257,
    comp_source: "https://www.pricecharting.com/game/baseball-cards-2018-topps-update/shohei-ohtani-us1",
    comp_date: "2026-12-25",
    notes: "Ohtani is PC. Johnny already owns two 2018 Topps Update #US1 PSA 9 (Supabase cards 109, 110), so PSA 10 is the upgrade target. PriceCharting PSA 10 $367.62 on Dec 25, 2026 (2 sales/day; recent PSA 10 sales 12/24 $380, 12/22 $375, 12/22 $372). Max buy 70% = $257. (70% PC; up to 80% at shows for cash/bulk/EOD). Was Flip/High at 60% ($221).",
  },
];

// ------------------------------------------------------------ CLI safety gate

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** True for a local Supabase stack (localhost / loopback). */
export function isLocalHost(host: string): boolean {
  return LOCAL_HOSTS.has(host.toLowerCase());
}

/**
 * Why the seed CLI must refuse to write, or null when writing is allowed.
 * Dry run (no --execute) never writes, so it is always allowed. --execute
 * against a non-local host also needs --allow-remote; --execute before
 * schema/036 is applied is refused because its columns do not exist yet.
 */
export function executeRefusal(opts: {
  execute: boolean;
  allowRemote: boolean;
  host: string;
  migrated?: boolean;
}): string | null {
  if (!opts.execute) return null;
  if (!isLocalHost(opts.host) && !opts.allowRemote) {
    return `Refusing --execute: Supabase host ${opts.host} is not local. Pass --allow-remote as well, once Johnny has said go.`;
  }
  if (opts.migrated === false) {
    return "Refusing --execute: migration 036 is not applied (notion_page_id / max_buy_price / source_url are missing).";
  }
  return null;
}

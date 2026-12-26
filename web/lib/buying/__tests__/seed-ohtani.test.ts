import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { IMPORT_SOURCES } from "../comps-api";
import {
  executeRefusal,
  isLocalHost,
  BASELINE_COMP_SOURCE, BASELINE_OBSERVED_ON, OHTANI_PC_TARGETS, PROD_FIXTURE_EXPECTED_UPDATES,
  PROD_OHTANI_ROWS_2026_12_25, attributesMatch, buildSeedPlan, buyingUpdatePayload, compUpdatePayload,
  formatPlan, matchExisting, normalizeCardNumber, normalizeParallel, normalizeSet, parseGrade,
  priorityRank, setYear, setsCompatible, summarizePlan,
  type ExistingBuyingRow, type ExistingComp, type NotionOhtaniTarget, type SeedPlan,
} from "../seed-ohtani";

const USER = "11111111-2222-3333-4444-555555555555";
const byTitle = (t: string) => OHTANI_PC_TARGETS.find((x) => x.title === t)!;
const fixture = (): ExistingBuyingRow[] => PROD_OHTANI_ROWS_2026_12_25.map((r) => ({ ...r }));

describe("OHTANI_PC_TARGETS data", () => {
  it("17 rows, unique ids and titles, sane numbers", () => {
    expect(OHTANI_PC_TARGETS).toHaveLength(17);
    expect(new Set(OHTANI_PC_TARGETS.map((t) => t.notion_page_id)).size).toBe(17);
    expect(new Set(OHTANI_PC_TARGETS.map((t) => t.title)).size).toBe(17);
    for (const t of OHTANI_PC_TARGETS) {
      expect(t.comp, t.title).toBeGreaterThan(0);
      expect(t.max_buy, t.title).toBeGreaterThan(0);
      expect(t.max_buy, t.title).toBeLessThan(t.comp);
      // Notion Max Buy is 70% of comp, whole dollars.
      expect(Math.abs(t.max_buy - t.comp * 0.7), t.title).toBeLessThanOrEqual(0.5 + 1e-9);
      expect(Number.isInteger(Math.round(t.comp * 100))).toBe(true);
      expect(t.notion_page_id).toMatch(/^[0-9a-f]{32}$/);
      expect(t.player).toBe("Shohei Ohtani");
      expect(t.year).toBe(2018);
      expect(t.comp_date).toBe("2026-12-25");
      expect(t.comp_source).toMatch(/^https:\/\/www\.pricecharting\.com\//);
      expect(t.notes.length).toBeGreaterThan(0);
      expect(() => parseGrade(t.grade)).not.toThrow();
      expect(priorityRank(t.priority)).not.toBeNull();
    }
  });
  it("spot values", () => {
    const b = byTitle("Ohtani 2018 Bowman #49 PSA 10");
    expect(b).toMatchObject({ comp: 394.75, max_buy: 276, set_name: "Bowman", card_number: "49", grade: "PSA 10",
      notion_page_id: "44161714c73881c2b1edd078736815bf" });
    expect(byTitle("Ohtani 2018 Bowman Topps Holiday #TH-SO PSA 9")).toMatchObject({ comp: 216.63, max_buy: 152 });
    expect(byTitle("Ohtani 2018 Bowman's Best #1 PSA 10")).toMatchObject({ comp: 418, max_buy: 293 });
    expect(byTitle("Ohtani 2018 Topps Opening Day #200 Blue Foil raw")).toMatchObject({ comp: 412.5, max_buy: 289, parallel: "Blue Foil", grade: "Raw" });
  });
  it("expected-update ids are real targets", () => {
    for (const id of Object.values(PROD_FIXTURE_EXPECTED_UPDATES)) {
      expect(OHTANI_PC_TARGETS.some((t) => t.notion_page_id === id)).toBe(true);
    }
  });
});

describe("normalizers", () => {
  it("parseGrade", () => {
    expect(parseGrade("PSA 10")).toEqual({ grader: "PSA", grade_min: 10 });
    expect(parseGrade("psa 9")).toEqual({ grader: "PSA", grade_min: 9 });
    expect(parseGrade("PSA10")).toEqual({ grader: "PSA", grade_min: 10 });
    expect(parseGrade(" BGS 9.5 ")).toEqual({ grader: "BGS", grade_min: 9.5 });
    for (const r of ["Raw", "raw", "RAW", "", "  ", null, undefined]) expect(parseGrade(r)).toEqual({ grader: null, grade_min: null });
    for (const b of ["PSA", "10", "PSA 10 GEM", "PSA-10"]) expect(() => parseGrade(b), b).toThrow(/Unrecognized grade/);
  });
  it("normalizeSet / setYear", () => {
    expect(normalizeSet("2018 Bowman's Best")).toBe("bowmans best");
    expect(normalizeSet("  2018   Topps  Chrome Update ")).toBe("topps chrome update");
    expect(normalizeSet("Topps Heritage High-Number")).toBe("topps heritage highnumber");
    expect(normalizeSet(null)).toBe("");
    expect(setYear("2018 Topps Chrome")).toBe(2018);
    expect(setYear("Topps Chrome")).toBeNull();
    expect(setYear(undefined)).toBeNull();
  });
  it("normalizeCardNumber / normalizeParallel / priorityRank", () => {
    expect(normalizeCardNumber("#hmt1")).toBe("HMT1");
    expect(normalizeCardNumber(" # 600 ")).toBe("600");
    expect(normalizeCardNumber(null)).toBe("");
    expect(normalizeParallel("Base")).toBeNull();
    expect(normalizeParallel(" BASE ")).toBeNull();
    expect(normalizeParallel("")).toBeNull();
    expect(normalizeParallel(null)).toBeNull();
    expect(normalizeParallel(" Blue Foil ")).toBe("blue foil");
    expect(priorityRank("High")).toBe(1);
    expect(priorityRank(" medium ")).toBe(2);
    expect(priorityRank("LOW")).toBe(3);
    expect(priorityRank("urgent")).toBeNull();
    expect(priorityRank(null)).toBeNull();
  });
  it("setsCompatible", () => {
    expect(setsCompatible("2018 Topps Heritage", "Topps Heritage High Number")).toBe(true);
    expect(setsCompatible("Topps Chrome", "Topps Chrome Update")).toBe(true);
    expect(setsCompatible("2018 Bowman's Best", "Bowmans Best")).toBe(true);
    expect(setsCompatible("2018 Bowman Chrome", "Bowman's Best")).toBe(false);
    expect(setsCompatible("Topps Chrome", "Topps Chromes")).toBe(false); // not a word boundary
    expect(setsCompatible("", "Topps")).toBe(false);
    expect(setsCompatible(null, null)).toBe(false);
    expect(setsCompatible("2018", "Topps")).toBe(false);
  });
});

describe("matchExisting / attributesMatch", () => {
  const heritage9 = byTitle("Ohtani 2018 Topps Heritage High Number #600 PSA 9");
  const bbest9 = byTitle("Ohtani 2018 Bowman's Best #1 PSA 9");
  const row = (o: Partial<ExistingBuyingRow>): ExistingBuyingRow => ({
    id: 900, title: "2018 Topps Heritage Shohei Ohtani #600 PSA 9", set_name: "2018 Topps Heritage", card_number: "600",
    parallel: null, grader: "PSA", grade_min: 9, status: "hunting", purpose: "pc", max_price: null, image_path: null, ...o,
  });

  it("notion_page_id wins over attributes", () => {
    const other = row({ id: 901, notion_page_id: heritage9.notion_page_id, title: "anything", card_number: "x" });
    const m = matchExisting(heritage9, [row({}), other]);
    expect(m).toMatchObject({ kind: "matched", matchedBy: "notion_page_id" });
    expect(m.kind === "matched" && m.row.id).toBe(901);
  });
  it("rows already holding a different notion id are not attribute candidates", () => {
    expect(matchExisting(heritage9, [row({ notion_page_id: "someone-else" })]).kind).toBe("none");
  });
  it("attribute mismatches", () => {
    expect(attributesMatch(heritage9, row({}))).toBe(true);
    expect(attributesMatch(heritage9, row({ grade_min: "9" }))).toBe(true); // numeric string from PostgREST
    expect(attributesMatch(heritage9, row({ grade_min: 10 }))).toBe(false);
    expect(attributesMatch(heritage9, row({ grader: "BGS" }))).toBe(false);
    expect(attributesMatch(heritage9, row({ card_number: "601" }))).toBe(false);
    expect(attributesMatch(heritage9, row({ parallel: "Chrome" }))).toBe(false);
    expect(attributesMatch(heritage9, row({ parallel: "Base" }))).toBe(true);
    expect(attributesMatch(heritage9, row({ set_name: "2019 Topps Heritage" }))).toBe(false);
    expect(attributesMatch(heritage9, row({ set_name: "Topps Heritage", year: 2019 }))).toBe(false);
    expect(attributesMatch(heritage9, row({ title: "Mike Trout #600" }))).toBe(false);
    expect(attributesMatch(heritage9, row({ title: "Heritage #600", player: "shohei ohtani" }))).toBe(true);
  });
  it("prod row 15 (Bowman Chrome #1 PSA 9) does NOT match Bowman's Best #1 PSA 9", () => {
    const r15 = PROD_OHTANI_ROWS_2026_12_25.find((r) => r.id === 15)!;
    expect(attributesMatch(bbest9, r15)).toBe(false);
    expect(matchExisting(bbest9, PROD_OHTANI_ROWS_2026_12_25).kind).toBe("none");
  });
  it("several candidates: exact normalized set wins, otherwise ambiguous", () => {
    const loose = row({ id: 1, set_name: "2018 Topps Heritage" });
    const exact = row({ id: 2, set_name: "2018 Topps Heritage High Number" });
    const m = matchExisting(heritage9, [loose, exact]);
    expect(m.kind === "matched" && m.row.id).toBe(2);
    const amb = matchExisting(heritage9, [row({ id: 1 }), row({ id: 2 })]);
    expect(amb.kind).toBe("ambiguous");
    expect(amb.kind === "ambiguous" && amb.candidates.map((c) => c.id)).toEqual([1, 2]);
    const amb2 = matchExisting(heritage9, [exact, row({ id: 3, set_name: "2018 Topps Heritage High Number" })]);
    expect(amb2.kind === "ambiguous" && amb2.candidates.map((c) => c.id)).toEqual([2, 3]);
  });
});

describe("buildSeedPlan against the prod fixture", () => {
  const plan = buildSeedPlan(fixture(), [], { userId: USER });

  it("throws without userId", () => {
    expect(() => buildSeedPlan(fixture(), [], { userId: "" })).toThrow(/userId/);
    expect(() => buildSeedPlan(fixture(), [], {} as never)).toThrow(/userId/);
  });
  it("updates exactly 11, 13, 14 to the expected notion ids, by attributes", () => {
    expect(plan.updates.map((u) => u.id).sort((a, b) => a - b)).toEqual([11, 13, 14]);
    for (const u of plan.updates) {
      expect(u.notion_page_id).toBe(PROD_FIXTURE_EXPECTED_UPDATES[u.id]);
      expect(u.matchedBy).toBe("attributes");
      expect(u.old_notion_page_id).toBeNull();
      expect(u.old_max_price).toBeNull();
      expect(u.unchanged).toBe(false);
      const t = OHTANI_PC_TARGETS.find((x) => x.notion_page_id === u.notion_page_id)!;
      expect(u.max_price).toBe(t.max_buy);
    }
  });
  it("update payload is ONLY notion_page_id and max_price (image_path etc. preserved)", () => {
    for (const u of plan.updates) {
      const p = buyingUpdatePayload(u);
      expect(Object.keys(p).sort()).toEqual(["max_price", "notion_page_id"]);
      expect(p).not.toHaveProperty("image_path");
      expect(p).not.toHaveProperty("title");
    }
  });
  it("ids 12 and 15 are untouched", () => {
    expect(plan.updates.some((u) => u.id === 12 || u.id === 15)).toBe(false);
    expect(plan.comps.some((c) => c.buying_list_id === 12 || c.buying_list_id === 15)).toBe(false);
  });
  it("14 inserts: pc / hunting / max_price === max_buy / notion id / user_id", () => {
    expect(plan.inserts).toHaveLength(14);
    const updatedNotion = new Set(plan.updates.map((u) => u.notion_page_id));
    for (const r of plan.inserts) {
      const t = OHTANI_PC_TARGETS.find((x) => x.notion_page_id === r.notion_page_id)!;
      expect(t).toBeDefined();
      expect(updatedNotion.has(r.notion_page_id)).toBe(false);
      expect(r).toMatchObject({ purpose: "pc", status: "hunting", user_id: USER, max_price: t.max_buy, title: t.title,
        player: "Shohei Ohtani", year: 2018, set_name: t.set_name, card_number: t.card_number, notes: t.notes,
        priority: priorityRank(t.priority) });
      const g = parseGrade(t.grade);
      expect([r.grader, r.grade_min]).toEqual([g.grader, g.grade_min]);
      expect(r.parallel).toBe(t.parallel === "Base" ? null : t.parallel);
    }
    expect(new Set([...plan.inserts.map((r) => r.notion_page_id), ...updatedNotion]).size).toBe(17);
  });
  it("17 baseline comp inserts with the Notion values", () => {
    expect(plan.comps).toHaveLength(17);
    expect(plan.skipped).toEqual([]);
    for (const c of plan.comps) {
      const t = OHTANI_PC_TARGETS.find((x) => x.notion_page_id === c.notion_page_id)!;
      expect(c.action).toBe("insert");
      expect(c.row).toEqual({
        user_id: USER, source: "pricecharting", price: t.comp, max_buy_price: t.max_buy,
        source_url: t.comp_source, observed_on: "2026-12-25", notes: t.notes,
      });
    }
    expect(BASELINE_OBSERVED_ON).toBe("2026-12-25");
    expect(BASELINE_COMP_SOURCE).toBe("pricecharting");
    const bowman = plan.comps.find((c) => c.title === "Ohtani 2018 Bowman #49 PSA 10")!;
    expect([bowman.row.price, bowman.row.max_buy_price, bowman.buying_list_id]).toEqual([394.75, 276, null]);
  });
  it("summary + formatPlan", () => {
    expect(summarizePlan(plan)).toEqual({ updates: 3, updatesUnchanged: 0, inserts: 14, compInserts: 17, compUpdates: 0, compUnchanged: 0, skipped: 0 });
    const text = formatPlan(plan);
    expect(text).toContain("Summary: 3 updates (0 unchanged), 14 inserts, comps 17 insert / 0 update / 0 unchanged, 0 skipped");
    expect(text).not.toContain(USER);
  });
  it("does not mutate its inputs", () => {
    const rows = fixture();
    const snap = JSON.stringify(rows);
    buildSeedPlan(rows, [], { userId: USER });
    expect(JSON.stringify(rows)).toBe(snap);
  });
});

/** Applies a plan the way scripts/seed-buying-ohtani.ts does, in memory. */
function apply(plan: SeedPlan, rows: ExistingBuyingRow[], comps: ExistingComp[]) {
  let nextId = 1000;
  for (const u of plan.updates) Object.assign(rows.find((r) => r.id === u.id)!, buyingUpdatePayload(u));
  for (const ins of plan.inserts) {
    rows.push({ id: nextId++, image_path: null, ...ins, grade_min: ins.grade_min });
  }
  for (const c of plan.comps) {
    const blid = c.buying_list_id ?? rows.find((r) => r.notion_page_id === c.notion_page_id)!.id;
    if (c.action === "insert") {
      comps.push({ id: nextId++, buying_list_id: blid, source: c.row.source, observed_on: c.row.observed_on,
        price: c.row.price.toFixed(2), max_buy_price: c.row.max_buy_price.toFixed(2), source_url: c.row.source_url, notes: c.row.notes });
    } else if (c.action === "update") {
      Object.assign(comps.find((x) => x.id === c.existing_comp_id)!, compUpdatePayload(c.row));
    }
  }
}

describe("idempotency", () => {
  it("second run: 0 inserts, everything unchanged, matched by notion_page_id", () => {
    const rows = fixture();
    const comps: ExistingComp[] = [];
    const before = new Map(rows.map((r) => [r.id, r.image_path]));
    apply(buildSeedPlan(rows, comps, { userId: USER }), rows, comps);
    for (const [id, img] of before) expect(rows.find((r) => r.id === id)!.image_path).toBe(img);
    expect(rows.find((r) => r.id === 12)!.notion_page_id ?? null).toBeNull();

    const again = buildSeedPlan(rows, comps, { userId: USER });
    expect(again.inserts).toEqual([]);
    expect(again.skipped).toEqual([]);
    expect(again.updates).toHaveLength(17);
    expect(again.updates.every((u) => u.unchanged && u.matchedBy === "notion_page_id")).toBe(true);
    expect(again.comps.every((c) => c.action === "unchanged")).toBe(true);
    expect(summarizePlan(again)).toMatchObject({ updates: 0, updatesUnchanged: 17, inserts: 0, compInserts: 0, compUpdates: 0, compUnchanged: 17 });
  });
  it("changed Notion values -> comp update by id, buying row update", () => {
    const rows = fixture();
    const comps: ExistingComp[] = [];
    apply(buildSeedPlan(rows, comps, { userId: USER }), rows, comps);
    const t0 = OHTANI_PC_TARGETS[0];
    const changed: NotionOhtaniTarget[] = OHTANI_PC_TARGETS.map((t) => (t === t0 ? { ...t, comp: 400, max_buy: 280 } : t));
    const p = buildSeedPlan(rows, comps, { userId: USER, targets: changed });
    const c = p.comps.find((x) => x.notion_page_id === t0.notion_page_id)!;
    expect(c.action).toBe("update");
    expect(c.existing_comp_id).toBeDefined();
    expect(compUpdatePayload(c.row)).toEqual({ price: 400, max_buy_price: 280, source_url: t0.comp_source, notes: t0.notes });
    expect(p.updates.find((u) => u.notion_page_id === t0.notion_page_id)).toMatchObject({ unchanged: false, max_price: 280, old_max_price: 276 });
    expect(p.inserts).toEqual([]);
  });
  it("comp on another source or day is not reused", () => {
    const rows = fixture();
    const comps: ExistingComp[] = [
      { id: 1, buying_list_id: 11, source: "manual", observed_on: "2026-12-25", price: "1" },
      { id: 2, buying_list_id: 11, source: "pricecharting", observed_on: "2026-12-24", price: "1" },
    ];
    const p = buildSeedPlan(rows, comps, { userId: USER });
    expect(p.comps.find((c) => c.buying_list_id === 11)!.action).toBe("insert");
  });
  it("same-day 'ebay sold' comps are not reused; baseline source is a 036 import source", () => {
    expect(IMPORT_SOURCES.has(BASELINE_COMP_SOURCE)).toBe(true);
    const rows = fixture();
    const comps: ExistingComp[] = [
      { id: 1, buying_list_id: 11, source: "ebay sold", observed_on: "2026-12-25", price: "1" },
      { id: 2, buying_list_id: 11, source: "ebay sold", observed_on: "2026-12-25", price: "2" },
    ];
    const p = buildSeedPlan(rows, comps, { userId: USER });
    const c = p.comps.find((x) => x.buying_list_id === 11)!;
    expect(c.action).toBe("insert");
    expect(c.row.source).toBe("pricecharting");
  });
});

describe("skips", () => {
  const heritage9 = byTitle("Ohtani 2018 Topps Heritage High Number #600 PSA 9");
  it("ambiguous candidates -> skipped, no update, no comp", () => {
    const rows = fixture();
    rows.push({ ...rows[0], id: 99 }); // duplicate of row 11
    const p = buildSeedPlan(rows, [], { userId: USER });
    expect(p.skipped.map((s) => s.notion_page_id)).toEqual([heritage9.notion_page_id]);
    expect(p.skipped[0].reason).toMatch(/ambiguous.*11, 99/);
    expect(p.updates.some((u) => u.id === 11 || u.id === 99)).toBe(false);
    expect(p.inserts.some((r) => r.notion_page_id === heritage9.notion_page_id)).toBe(false);
    expect(p.comps.some((c) => c.notion_page_id === heritage9.notion_page_id)).toBe(false);
  });
  it("non-hunting match -> skipped, not inserted", () => {
    const rows = fixture();
    rows.find((r) => r.id === 11)!.status = "bought";
    const p = buildSeedPlan(rows, [], { userId: USER });
    expect(p.skipped).toHaveLength(1);
    expect(p.skipped[0].reason).toMatch(/status 'bought'/);
    expect(p.updates.some((u) => u.id === 11)).toBe(false);
    expect(p.inserts).toHaveLength(14);
  });
  it("row owned by a different user -> skipped", () => {
    const rows = fixture();
    rows.find((r) => r.id === 13)!.user_id = "someone-else";
    const p = buildSeedPlan(rows, [], { userId: USER });
    expect(p.skipped.map((s) => s.reason)).toEqual([expect.stringMatching(/different user_id/)]);
  });
  it("two targets claiming one row -> second skipped", () => {
    const rows = fixture();
    const t = heritage9;
    const dup: NotionOhtaniTarget = { ...t, notion_page_id: "f".repeat(32), title: "dup" };
    const p = buildSeedPlan(rows, [], { userId: USER, targets: [t, dup] });
    expect(p.updates.map((u) => u.id)).toEqual([11]);
    expect(p.skipped[0]).toMatchObject({ title: "dup", reason: expect.stringMatching(/already matched/) });
  });
});

describe("CLI script", () => {
  // The CLI's top level runs parseArgs + process.exit, so it is not imported
  // here. Its gate decision is executeRefusal() (unit-tested below); these
  // tests pin that the CLI actually consults it before any client/write, and
  // run the real script once to prove a remote --execute exits non-zero.
  const scriptPath = join(__dirname, "..", "..", "..", "scripts", "seed-buying-ohtani.ts");
  const src = readFileSync(scriptPath, "utf8");
  const gateCalls = [...src.matchAll(/const refusal = executeRefusal\(\{([^}]*)\}\);\s*if \(refusal\) die\(refusal\);/g)];
  const firstWrite = Math.min(
    ...[/\.update\(/, /\.insert\(/, /\.delete\(/, /\.rpc\(/].map((re) => src.search(re)).filter((i) => i >= 0),
  );

  it("never upserts or deletes", () => {
    expect(src).not.toMatch(/\.upsert\(/);
    expect(src).not.toMatch(/\.delete\(/);
  });
  it("gates on executeRefusal(execute, allow-remote, host) and dies before creating a client", () => {
    expect(gateCalls.length).toBeGreaterThanOrEqual(2);
    const [pre] = gateCalls;
    expect(pre[1]).toMatch(/execute: values\.execute/);
    expect(pre[1]).toMatch(/allowRemote: values\["allow-remote"\]/);
    expect(pre[1]).toMatch(/host\b/);
    expect(pre.index!).toBeLessThan(src.indexOf("createClient(url"));
    // die() must actually exit non-zero.
    expect(src).toMatch(/function die\([^)]*\): never \{\s*console\.error\(msg\);\s*process\.exit\(code\);/);
  });
  it("re-checks the gate (with migrated) after the dry-run return and before the first write", () => {
    const post = gateCalls[gateCalls.length - 1];
    expect(post[1]).toMatch(/execute: values\.execute/);
    expect(post[1]).toMatch(/allowRemote: values\["allow-remote"\]/);
    expect(post[1]).toMatch(/\bmigrated\b/);
    const dryReturn = src.search(/if \(!values\.execute\) \{[^}]*return;\s*\}/);
    expect(dryReturn).toBeGreaterThan(0);
    expect(dryReturn).toBeLessThan(post.index!);
    expect(firstWrite).toBeGreaterThan(post.index!);
  });
  it("running it with --execute against a remote host exits 1 with the refusal, before any network", () => {
    // .invalid never resolves, so even a broken gate could not reach a real DB.
    const r = spawnSync(join(__dirname, "..", "..", "..", "node_modules", ".bin", "tsx"), [scriptPath, "--execute"], {
      env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: "https://seed-gate-test.invalid", SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "not-a-key" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Refusing --execute: Supabase host seed-gate-test\.invalid is not local/);
    expect(r.stdout).not.toMatch(/Mode: EXECUTE/);
  }, 40_000);
  it("uses the pure planner and payload helpers", () => {
    for (const name of ["buildSeedPlan", "buyingUpdatePayload", "compUpdatePayload"]) expect(src).toContain(name);
  });
});

describe("executeRefusal (CLI safety gate)", () => {
  const remote = "abcd.supabase.co";
  it("never refuses a dry run, even remote and pre-036", () => {
    expect(executeRefusal({ execute: false, allowRemote: false, host: remote, migrated: false })).toBeNull();
  });
  it("refuses --execute on a remote host without --allow-remote", () => {
    expect(executeRefusal({ execute: true, allowRemote: false, host: remote })).toMatch(/not local/);
  });
  it("allows --execute locally without --allow-remote", () => {
    for (const h of ["localhost", "127.0.0.1", "::1", "LOCALHOST"]) {
      expect(isLocalHost(h)).toBe(true);
      expect(executeRefusal({ execute: true, allowRemote: false, host: h, migrated: true })).toBeNull();
    }
  });
  it("allows remote --execute only with --allow-remote and 036 applied", () => {
    expect(executeRefusal({ execute: true, allowRemote: true, host: remote, migrated: true })).toBeNull();
    expect(executeRefusal({ execute: true, allowRemote: true, host: remote, migrated: false })).toMatch(/036/);
  });
  it("does not treat lookalike hosts as local", () => {
    expect(isLocalHost("localhost.evil.com")).toBe(false);
    expect(isLocalHost("127.0.0.2")).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  chartDomain, computeTrend, fetchCompsForTargets, formatAxisDate, formatAxisUsd, formatDelta,
  gapVsMax, groupCompsByTarget, isMissingColumnError, normalizeCompRow, safeHttpUrl,
  sortChronological, sortNewestFirst, sparkCents, toCents, todayInLA, trendColor, type CompPoint,
} from "../comp-history";
import { fakeDb } from "./fake-db";

const c = (id: number, price: number, observed_on: string, created_at = "2026-01-01T00:00:00Z", buying_list_id = 1): CompPoint =>
  ({ id, buying_list_id, price, source: "manual", observed_on, notes: null, max_buy_price: null, source_url: null, created_at });

describe("isMissingColumnError", () => {
  it("detects codes and messages", () => {
    expect(isMissingColumnError({ code: "42703", message: "column comps.max_buy_price does not exist" })).toBe(true);
    expect(isMissingColumnError({ code: "PGRST204", message: "x" })).toBe(true);
    expect(isMissingColumnError({ message: "Could not find the 'source_url' column" })).toBe(true);
    expect(isMissingColumnError({ code: "23514", message: 'violates check constraint "comps_max_buy_price_nonneg"' })).toBe(false);
    expect(isMissingColumnError(null)).toBe(false);
    expect(isMissingColumnError({ code: "42501", message: "permission denied" })).toBe(false);
  });
});

describe("normalize / sort / group", () => {
  it("normalizes numeric strings and absent 036 columns", () => {
    const p = normalizeCompRow({ id: "3", buying_list_id: 2, price: "12.50", source: null, observed_on: "2026-09-01", created_at: "t" });
    expect(p).toMatchObject({ id: 3, price: 12.5, max_buy_price: null, source_url: null, notes: null });
    expect(normalizeCompRow({ id: 1, price: 1, max_buy_price: "238.00" }).max_buy_price).toBe(238);
  });
  it("sorts newest first and reverses exactly", () => {
    const rows = [c(1, 1, "2026-09-01"), c(2, 2, "2026-09-03"), c(3, 3, "2026-09-03", "2026-09-03T05:00:00Z"), c(4, 4, "2026-09-03", "2026-09-03T05:00:00Z")];
    const nf = sortNewestFirst(rows);
    expect(nf.map((r) => r.id)).toEqual([4, 3, 2, 1]);
    expect(sortChronological(rows).map((r) => r.id)).toEqual([1, 2, 3, 4]);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    const g = groupCompsByTarget([c(1, 1, "2026-01-01", undefined, 7), c(2, 1, "2026-02-01", undefined, 7), c(3, 1, "2026-01-01", undefined, 8)]);
    expect(g.get(7)!.map((r) => r.id)).toEqual([2, 1]);
    expect(g.get(8)!.length).toBe(1);
  });
});

describe("trend", () => {
  it("compares latest with oldest", () => {
    const t = computeTrend([c(2, 120, "2026-09-10"), c(1, 110, "2026-09-01"), c(3, 115, "2026-09-05")]);
    expect(t).toMatchObject({ direction: "up", pct: 9.1, count: 3 });
    expect(t.first!.id).toBe(1);
    expect(t.latest!.id).toBe(2);
    expect(formatDelta(t)).toEqual({ text: "▲ +9.1%", tone: "pos" });
    const d = computeTrend([c(1, 395, "2026-09-01"), c(2, 375, "2026-09-02")]);
    expect(formatDelta(d)).toEqual({ text: "▼ -5.1%", tone: "neg" });
    const f = computeTrend([c(1, 10000, "2026-09-01"), c(2, 10001, "2026-09-02")]);
    expect(f.direction).toBe("flat");
    expect(formatDelta(f)).toEqual({ text: "— 0%", tone: "muted" });
  });
  it("handles small counts and zero", () => {
    expect(computeTrend([])).toMatchObject({ direction: "none", pct: null, count: 0 });
    expect(formatDelta(computeTrend([]))).toEqual({ text: "—", tone: "muted" });
    expect(formatDelta(computeTrend([c(1, 5, "2026-01-01")])).text).toBe("1 comp");
    expect(computeTrend([c(1, 0, "2026-01-01"), c(2, 5, "2026-01-02")])).toMatchObject({ direction: "up", pct: null });
  });
});

describe("chart helpers", () => {
  it("sparkCents is chronological integer cents", () => {
    expect(sparkCents([c(2, 1.1, "2026-02-01"), c(1, 0.295, "2026-01-01")])).toEqual([30, 110]);
  });
  it("chartDomain includes max all-in and pads", () => {
    const [lo, hi] = chartDomain([226, 395], 238);
    expect(lo).toBeLessThanOrEqual(209);
    expect(hi).toBeGreaterThanOrEqual(412);
    expect(chartDomain([100, 120], 300)[1]).toBeGreaterThanOrEqual(300);
    expect(chartDomain([5, 6], null)[0]).toBeGreaterThanOrEqual(0);
    expect(chartDomain([50], null)).toEqual([45, 55]);
    expect(chartDomain([0], null)).toEqual([0, 1]);
    expect(chartDomain([], null)).toEqual([0, 10]);
    expect(chartDomain([1, 2], null)[0]).toBe(0);
  });
  it("formats axes", () => {
    expect(formatAxisDate("2026-09-20")).toBe("Sep 20");
    expect(formatAxisDate("2026-01-01")).toBe("Jan 1");
    expect(formatAxisUsd(200)).toBe("$200");
    expect(formatAxisUsd(1000)).toBe("$1k");
    expect(formatAxisUsd(1250)).toBe("$1.3k");
    expect(formatAxisUsd(999.6)).toBe("$1k");
    expect(formatAxisUsd(0)).toBe("$0");
  });
  it("gapVsMax", () => {
    expect(gapVsMax(395, 238)).toEqual({ text: "+$157 over max", over: true });
    expect(gapVsMax(226, 238)).toEqual({ text: "-$12 under max", over: false });
    expect(gapVsMax(238.2, 238)).toEqual({ text: "at max", over: false });
    expect(gapVsMax(1, null)).toBeNull();
  });
  it("safeHttpUrl", () => {
    expect(safeHttpUrl("HTTPS://example.com/x")).toBe("HTTPS://example.com/x");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("ftp://x")).toBeNull();
    expect(safeHttpUrl(null)).toBeNull();
  });
  it("todayInLA", () => {
    expect(todayInLA(new Date("2026-12-26T07:30:00Z"))).toBe("2026-12-25");
    expect(todayInLA(new Date("2026-12-26T08:30:00Z"))).toBe("2026-12-26");
  });
});

describe("fetchCompsForTargets", () => {
  const rows = () => ({ comps: [
    { id: 1, buying_list_id: 1, price: "10.00", source: "manual", observed_on: "2026-09-01", notes: null, created_at: "2026-09-01T00:00:00Z", max_buy_price: "8.00", source_url: null },
    { id: 2, buying_list_id: 1, price: "12.00", source: "manual", observed_on: "2026-09-02", notes: null, created_at: "2026-09-02T00:00:00Z" },
    { id: 3, buying_list_id: 2, price: "1.00", source: "manual", observed_on: "2026-09-02", notes: null, created_at: "2026-09-02T00:00:00Z" },
  ] });
  it("no ids -> no query", async () => {
    const f = fakeDb(rows());
    expect(await fetchCompsForTargets(f.db, [])).toEqual({ comps: [], extended: true, error: null });
    expect(f.log.length).toBe(0);
  });
  it("extended after 036", async () => {
    const f = fakeDb(rows());
    const r = await fetchCompsForTargets(f.db, [1]);
    expect(r.extended).toBe(true);
    expect(r.comps.map((x) => x.id)).toEqual([2, 1]);
    expect(r.comps[1].max_buy_price).toBe(8);
  });
  it("falls back to base columns before 036", async () => {
    const f = fakeDb(rows(), { migrated: false });
    const r = await fetchCompsForTargets(f.db, [1, 2]);
    expect(r).toMatchObject({ extended: false, error: null });
    expect(r.comps.length).toBe(3);
    expect(r.comps.every((x) => x.max_buy_price === null)).toBe(true);
    expect(f.log.length).toBe(2);
  });
  it("never throws", async () => {
    const r = await fetchCompsForTargets({ from: () => { throw new Error("boom"); } } as never, [1]);
    expect(r).toEqual({ comps: [], extended: false, error: "boom" });
  });
});

// ---------------------------------------------------------------- extended

describe("isMissingColumnError (matrix)", () => {
  const cases: [Parameters<typeof isMissingColumnError>[0], boolean][] = [
    [{ code: "42703", message: "" }, true],
    [{ code: "42703", message: null }, true],
    [{ code: "PGRST204", message: "Could not find the 'max_buy_price' column of 'comps' in the schema cache" }, true],
    [{ code: null, message: 'column comps.source_url does not exist' }, true],
    [{ message: "column buying_list.notion_page_id does not exist" }, true],
    [{ code: "", message: "MAX_BUY_PRICE something" }, true],
    // A coded error naming the column is missing only when the phrase says so.
    [{ code: "XX000", message: "column max_buy_price does not exist" }, true],
    [{ code: "23514", message: 'new row for relation "comps" violates check constraint "comps_max_buy_price_nonneg"' }, false],
    [{ code: "23514", message: "max_buy_price violates check constraint" }, false],
    [{ code: "23505", message: 'duplicate key value violates unique constraint "buying_list_notion_page_id_uniq"' }, false],
    [{ code: "", message: "column comps.price does not exist" }, false],
    [{ code: "", message: "" }, false],
    [{}, false],
    [undefined, false],
    [null, false],
  ];
  for (const [e, want] of cases) {
    it(`${JSON.stringify(e)} -> ${want}`, () => expect(isMissingColumnError(e)).toBe(want));
  }
});

describe("normalizeCompRow (extended)", () => {
  it("converts every numeric string and keeps 036 values", () => {
    const p = normalizeCompRow({
      id: "42", buying_list_id: "7", price: "394.75", source: "pricecharting", observed_on: "2026-12-25",
      notes: "n", max_buy_price: "276.00", source_url: "https://x.com", created_at: "2026-12-25T00:00:00Z",
    });
    expect(p).toEqual({
      id: 42, buying_list_id: 7, price: 394.75, source: "pricecharting", observed_on: "2026-12-25",
      notes: "n", max_buy_price: 276, source_url: "https://x.com", created_at: "2026-12-25T00:00:00Z",
    });
    expect(typeof p.price).toBe("number");
  });
  it("bad / empty numerics -> null (max) or 0 (price)", () => {
    const p = normalizeCompRow({ id: 1, buying_list_id: 1, price: "abc", max_buy_price: "", observed_on: null, created_at: undefined });
    expect(p.price).toBe(0);
    expect(p.max_buy_price).toBeNull();
    expect(p.observed_on).toBe("");
    expect(p.created_at).toBe("");
    expect(normalizeCompRow({ id: 1, max_buy_price: "0" }).max_buy_price).toBe(0);
  });
});

describe("sorting ties", () => {
  it("observed_on desc, then created_at desc, then id desc", () => {
    const rows = [
      c(1, 1, "2026-09-05", "2026-09-05T01:00:00Z"),
      c(2, 1, "2026-09-05", "2026-09-05T03:00:00Z"),
      c(3, 1, "2026-09-05", "2026-09-05T03:00:00Z"),
      c(4, 1, "2026-09-06", "2026-09-01T00:00:00Z"), // newer day wins despite older created_at
      c(5, 1, "2026-09-04", "2026-12-01T00:00:00Z"),
    ];
    expect(sortNewestFirst(rows).map((r) => r.id)).toEqual([4, 3, 2, 1, 5]);
    expect(sortChronological(rows).map((r) => r.id)).toEqual([5, 1, 2, 3, 4]);
    // Input order never matters.
    expect(sortNewestFirst([...rows].reverse()).map((r) => r.id)).toEqual([4, 3, 2, 1, 5]);
  });
  it("timezone offsets in created_at compare as instants, unparseable as 0", () => {
    const a = c(1, 1, "2026-09-05", "2026-09-05T10:00:00+05:00"); // 05:00Z
    const b = c(2, 1, "2026-09-05", "2026-09-05T06:00:00Z");
    expect(sortNewestFirst([a, b]).map((r) => r.id)).toEqual([2, 1]);
    const bad = c(9, 1, "2026-09-05", "not a date");
    expect(sortNewestFirst([bad, b]).map((r) => r.id)).toEqual([2, 9]);
  });
  it("groupCompsByTarget keeps each list newest first, handles empty", () => {
    expect(groupCompsByTarget([]).size).toBe(0);
    const g = groupCompsByTarget([c(1, 1, "2026-01-01", "2026-01-01T01:00:00Z", 3), c(2, 1, "2026-01-01", "2026-01-01T02:00:00Z", 3)]);
    expect(g.get(3)!.map((r) => r.id)).toEqual([2, 1]);
  });
});

describe("computeTrend / formatDelta (extended)", () => {
  it("latest vs oldest regardless of input order, ignores middle", () => {
    const rows = [c(1, 100, "2026-01-01"), c(2, 500, "2026-02-01"), c(3, 90, "2026-03-01"), c(4, 110, "2026-04-01")];
    for (const order of [rows, [...rows].reverse(), [rows[2], rows[0], rows[3], rows[1]]]) {
      const t = computeTrend(order);
      expect(t.first!.id).toBe(1);
      expect(t.latest!.id).toBe(4);
      expect(t.pct).toBe(10);
      expect(formatDelta(t).text).toBe("▲ +10.0%");
    }
  });
  it("one comp: none, first === latest", () => {
    const t = computeTrend([c(1, 5, "2026-01-01")]);
    expect(t).toMatchObject({ direction: "none", pct: null, count: 1 });
    expect(t.first).toBe(t.latest);
  });
  it("zero comps", () => {
    expect(computeTrend([])).toEqual({ direction: "none", pct: null, count: 0, first: null, latest: null });
  });
  it("flat: exact and rounded-to-zero both ways, no -0", () => {
    expect(computeTrend([c(1, 50, "2026-01-01"), c(2, 50, "2026-01-02")])).toMatchObject({ direction: "flat", pct: 0 });
    const up = computeTrend([c(1, 10000, "2026-01-01"), c(2, 10004, "2026-01-02")]); // +0.04%
    expect(up).toMatchObject({ direction: "flat", pct: 0 });
    const down = computeTrend([c(1, 10000, "2026-01-01"), c(2, 9996, "2026-01-02")]); // -0.04%
    expect(down.direction).toBe("flat");
    expect(Object.is(down.pct, -0)).toBe(false);
    expect(formatDelta(down)).toEqual({ text: "— 0%", tone: "muted" });
    // 0.05% rounds to 0.1 -> up
    expect(computeTrend([c(1, 10000, "2026-01-01"), c(2, 10005, "2026-01-02")])).toMatchObject({ direction: "up", pct: 0.1 });
  });
  it("oldest price 0: pct null, direction by sign, glyph only", () => {
    const up = computeTrend([c(1, 0, "2026-01-01"), c(2, 5, "2026-01-02")]);
    expect(formatDelta(up)).toEqual({ text: "▲", tone: "pos" });
    const flat = computeTrend([c(1, 0, "2026-01-01"), c(2, 0, "2026-01-02")]);
    expect(flat).toMatchObject({ direction: "flat", pct: null });
    expect(formatDelta(flat).text).toBe("— 0%");
  });
  it("exact formatDelta strings", () => {
    expect(formatDelta(computeTrend([c(1, 110, "2026-01-01"), c(2, 120, "2026-01-02")])).text).toBe("▲ +9.1%");
    expect(formatDelta(computeTrend([c(1, 395, "2026-01-01"), c(2, 375, "2026-01-02")])).text).toBe("▼ -5.1%");
    expect(formatDelta(computeTrend([c(1, 100, "2026-01-01"), c(2, 50, "2026-01-02")])).text).toBe("▼ -50.0%");
    expect(formatDelta(computeTrend([c(1, 100, "2026-01-01"), c(2, 300, "2026-01-02")])).text).toBe("▲ +200.0%");
  });
  it("trendColor", () => {
    expect(trendColor("up")).toBe("#5ce0a1");
    expect(trendColor("down")).toBe("#ff6b78");
    expect(trendColor("flat")).toBe("var(--color-ink-muted)");
    expect(trendColor("none")).toBe("var(--color-ink-muted)");
    expect(trendColor("bogus" as never)).toBe("var(--color-ink-muted)");
  });
});

describe("toCents / sparkCents (extended)", () => {
  it("integer cents without float drift", () => {
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents(394.75)).toBe(39475);
    expect(toCents(19.99)).toBe(1999);
    expect(toCents(1.15)).toBe(115);
    expect(toCents(0)).toBe(0);
    for (let i = 0; i < 500; i++) {
      const cents = Math.floor(Math.random() * 10_000_000);
      expect(toCents(cents / 100)).toBe(cents);
    }
  });
  it("sparkCents is chronological and all integers", () => {
    const out = sparkCents([c(3, 394.75, "2026-03-01"), c(1, 0.1 + 0.2, "2026-01-01"), c(2, 216.63, "2026-02-01")]);
    expect(out).toEqual([30, 21663, 39475]);
    expect(out.every(Number.isInteger)).toBe(true);
    expect(sparkCents([])).toEqual([]);
  });
});

describe("chartDomain (property)", () => {
  // Deterministic PRNG so failures reproduce.
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const check = (prices: number[], max: number | null) => {
    const [lo, hi] = chartDomain(prices, max);
    const all = (max === null ? prices : [...prices, max]).filter(Number.isFinite);
    const label = JSON.stringify({ prices, max, lo, hi });
    expect(lo, label).toBeLessThan(hi);
    expect(lo, label).toBeLessThanOrEqual(Math.min(...all));
    expect(hi, label).toBeGreaterThanOrEqual(Math.max(...all));
    if (all.every((v) => v >= 0)) expect(lo, label).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(lo) && Number.isInteger(hi), label).toBe(true);
  };
  it("non-negative inputs: contains every price and maxAllIn, lo >= 0", () => {
    for (let i = 0; i < 2000; i++) {
      const scale = [1, 10, 100, 1000, 100000][i % 5];
      const n = 1 + Math.floor(rnd() * 8);
      const prices = Array.from({ length: n }, () => Math.round(rnd() * scale * 100) / 100);
      const max = rnd() < 0.3 ? null : Math.round(rnd() * scale * 2 * 100) / 100;
      check(prices, max);
    }
  });
  it("negative maxAllIn (flip targets) is included: lo goes below 0", () => {
    for (let i = 0; i < 1000; i++) {
      const scale = [1, 10, 100, 1000][i % 4];
      const n = 1 + Math.floor(rnd() * 6);
      const prices = Array.from({ length: n }, () => Math.round(rnd() * scale * 100) / 100);
      const max = -Math.round((0.01 + rnd()) * scale * 100) / 100;
      check(prices, max);
      expect(chartDomain(prices, max)[0]).toBeLessThan(0);
    }
    const [lo] = chartDomain([100, 120], -40);
    expect(lo).toBeLessThanOrEqual(-40);
  });
  it("pads above max when there is range", () => {
    const [, hi] = chartDomain([100, 200], null);
    expect(hi).toBeGreaterThan(200);
    const [, hi2] = chartDomain([100, 120], 300);
    expect(hi2).toBeGreaterThan(300);
  });
  it("ignores non-finite inputs", () => {
    expect(chartDomain([NaN, Infinity], NaN)).toEqual([0, 10]);
    expect(chartDomain([50, NaN], Infinity)).toEqual(chartDomain([50], null));
  });
});

describe("formatters (extended)", () => {
  it("formatAxisDate never shifts by timezone", () => {
    expect(formatAxisDate("2026-01-01")).toBe("Jan 1");
    expect(formatAxisDate("2026-12-31")).toBe("Dec 31");
    expect(formatAxisDate("2026-12-25T23:59:59-08:00")).toBe("Dec 25");
    expect(formatAxisDate("garbage")).toBe("garbage");
    expect(formatAxisDate("2026-13-01")).toBe("2026-13-01");
    expect(formatAxisDate("2026-00-10")).toBe("2026-00-10");
  });
  it("formatAxisUsd", () => {
    expect(formatAxisUsd(999)).toBe("$999");
    expect(formatAxisUsd(12000)).toBe("$12k");
    expect(formatAxisUsd(1_500_000)).toBe("$1.5M");
    expect(formatAxisUsd(-200)).toBe("-$200");
    expect(formatAxisUsd(-1500)).toBe("-$1.5k");
    expect(formatAxisUsd(0.4)).toBe("$0");
    expect(formatAxisUsd(NaN)).toBe("$0");
    expect(formatAxisUsd(999_960)).toBe("$1M");
  });
  it("gapVsMax", () => {
    expect(gapVsMax(395, 238)).toEqual({ text: "+$157 over max", over: true });
    expect(gapVsMax(226, 238)).toEqual({ text: "-$12 under max", over: false });
    expect(gapVsMax(5000, 2500)).toEqual({ text: "+$2,500 over max", over: true });
    expect(gapVsMax(1, null)).toBeNull();
    expect(gapVsMax(NaN, 5)).toBeNull();
    expect(gapVsMax(5, Infinity)).toBeNull();
  });
  it("safeHttpUrl", () => {
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("JavaScript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,<script>")).toBeNull();
    expect(safeHttpUrl("ftp://x.com")).toBeNull();
    expect(safeHttpUrl("//evil.com")).toBeNull();
    expect(safeHttpUrl("http://")).toBeNull();
    expect(safeHttpUrl("")).toBeNull();
    expect(safeHttpUrl(undefined)).toBeNull();
    expect(safeHttpUrl(" http://x")).toBe("http://x");
    expect(safeHttpUrl("HTTPS://EXAMPLE.com")).toBe("HTTPS://EXAMPLE.com");
    expect(safeHttpUrl("https://www.pricecharting.com/game/a/b?x=1")).toBe("https://www.pricecharting.com/game/a/b?x=1");
  });
  it("todayInLA across DST and year boundaries", () => {
    expect(todayInLA(new Date("2026-12-26T07:30:00Z"))).toBe("2026-12-25");
    expect(todayInLA(new Date("2027-01-01T07:59:59Z"))).toBe("2026-12-31");
    expect(todayInLA(new Date("2026-07-04T06:59:00Z"))).toBe("2026-07-03"); // PDT, UTC-7
    expect(todayInLA(new Date("2026-07-04T07:00:00Z"))).toBe("2026-07-04");
    expect(todayInLA()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("fetchCompsForTargets (extended)", () => {
  const base = { source: "manual", notes: null };
  it("dedupes / filters ids and uses one .in() query", async () => {
    const f = fakeDb({ comps: [{ id: 1, buying_list_id: 1, price: "1", observed_on: "2026-01-01", created_at: "x", ...base }] });
    const r = await fetchCompsForTargets(f.db, [1, 1, 0, -3, 1.5, NaN]);
    expect(r.comps.length).toBe(1);
    expect(f.log.length).toBe(1);
    expect(await fetchCompsForTargets(f.db, [0, -1])).toEqual({ comps: [], extended: true, error: null });
    expect(f.log.length).toBe(1);
  });
  it("extended success selects the 036 columns", async () => {
    const f = fakeDb({ comps: [] });
    await fetchCompsForTargets(f.db, [1]);
    expect(f.log[0].cols).toContain("max_buy_price");
    expect(f.log[0].cols).toContain("source_url");
  });
  it("42703 fallback: base columns, extended false, 036 fields null", async () => {
    const f = fakeDb({ comps: [{ id: 1, buying_list_id: 1, price: "1", observed_on: "2026-01-01", created_at: "x", source_url: "https://x", ...base }] }, { migrated: false });
    const r = await fetchCompsForTargets(f.db, [1]);
    expect(r.extended).toBe(false);
    expect(r.error).toBeNull();
    expect(f.log[1].cols).not.toContain("max_buy_price");
    expect(r.comps[0]).toMatchObject({ max_buy_price: null, source_url: null });
  });
  const errDb = (error: { code: string; message: string }, calls: string[] = []) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "in", "order"]) q[m] = (a: string) => { if (m === "select") calls.push(a); return q; };
    q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error }).then(res);
    return { from: () => q } as never;
  };
  it("other errors: empty + message, no retry", async () => {
    const calls: string[] = [];
    const r = await fetchCompsForTargets(errDb({ code: "42501", message: "permission denied" }, calls), [1]);
    expect(r).toEqual({ comps: [], extended: true, error: "permission denied" });
    expect(calls.length).toBe(1);
  });
  it("23514 naming max_buy_price is NOT treated as missing column", async () => {
    const calls: string[] = [];
    const r = await fetchCompsForTargets(errDb({ code: "23514", message: "comps max_buy_price check" }, calls), [1]);
    expect(r.error).toBe("comps max_buy_price check");
    expect(calls.length).toBe(1);
  });
  it("empty message -> generic error string", async () => {
    const r = await fetchCompsForTargets(errDb({ code: "500", message: "" }), [1]);
    expect(r.error).toBe("comps query failed");
  });
  it("rejected promise inside the client never throws", async () => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "in", "order"]) q[m] = () => q;
    q.then = (_res: unknown, rej: (e: unknown) => unknown) => Promise.reject(new Error("socket hang up")).catch(rej);
    const r = await fetchCompsForTargets({ from: () => q } as never, [1]);
    expect(r).toEqual({ comps: [], extended: false, error: "socket hang up" });
  });
  it("non-Error throw", async () => {
    const r = await fetchCompsForTargets({ from: () => { throw "str"; } } as never, [1]);
    expect(r.error).toBe("comps query failed");
  });
});

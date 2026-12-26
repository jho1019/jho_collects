import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { computeTrend, type CompPoint } from "@/lib/buying/comp-history";

// Server-rendered markup checks for the /buying comp-history UI (node env, no
// DOM). The server actions file pulls next/cache + the cookie-bound Supabase
// client, so it is replaced wholesale.
vi.mock("@/app/(app)/buying/actions", () => ({
  addComp: async () => ({}),
  updateBuyingListNotes: async () => ({}),
}));

const { default: CompInput } = await import("@/components/CompInput");
const { default: TrendCell } = await import("../TrendCell");
const { default: CompLog } = await import("../CompLog");
const { default: MobilePriceTrend } = await import("../MobilePriceTrend");
const { default: CompTrendChart } = await import("../CompTrendChart");
const { default: BuyingTable } = await import("../BuyingTable");
const { default: BuyingTargetCard } = await import("@/components/BuyingTargetCard");
const { DeltaBadge, SourcePill, toneClass, wholeUsd } = await import("../shared");

const WEB = join(__dirname, "..", "..", "..");

let nid = 1;
const comp = (price: number, observed_on: string, o: Partial<CompPoint> = {}): CompPoint => ({
  id: nid++, buying_list_id: 7, price, source: "manual", observed_on, notes: null, max_buy_price: null,
  source_url: null, created_at: `${observed_on}T00:00:00Z`, ...o,
});
const order = (html: string, needles: string[]) => needles.map((n) => html.indexOf(n));
const ascending = (xs: number[]) => xs.every((x, i) => x >= 0 && (i === 0 || x > xs[i - 1]));

describe("CompInput", () => {
  const src = readFileSync(join(WEB, "components", "CompInput.tsx"), "utf8");
  it("no longer has its own portal popup", () => {
    expect(src).not.toMatch(/createPortal/);
    expect(src).not.toMatch(/react-dom/);
  });
  it("age line is a toggle button only when onToggleHistory is given", () => {
    const withToggle = renderToStaticMarkup(h(CompInput, { itemId: 1, current: 12.5, ageLabel: "3d old", onToggleHistory: () => {}, historyOpen: true }));
    expect(withToggle).toMatch(/<button[^>]*aria-expanded="true"[^>]*>3d old/);
    const closed = renderToStaticMarkup(h(CompInput, { itemId: 1, current: 12.5, ageLabel: "3d old", onToggleHistory: () => {} }));
    expect(closed).toContain('aria-expanded="false"');
    const plain = renderToStaticMarkup(h(CompInput, { itemId: 1, current: 12.5, ageLabel: "3d old" }));
    expect(plain).not.toContain("<button");
    expect(plain).not.toContain("aria-expanded");
    expect(plain).toMatch(/<span[^>]*>3d old<\/span>/);
  });
  it("value, stale tone, no age line without a comp", () => {
    const html = renderToStaticMarkup(h(CompInput, { itemId: 1, current: 12.5, ageLabel: "40d old", stale: true }));
    expect(html).toContain('value="12.50"');
    expect(html).toContain("text-amber");
    const none = renderToStaticMarkup(h(CompInput, { itemId: 1, current: null, ageLabel: "x", onToggleHistory: () => {} }));
    expect(none).not.toContain("<button");
    expect(none).toContain('value=""');
  });
});

describe("TrendCell", () => {
  const render = (comps: CompPoint[], open = false) =>
    renderToStaticMarkup(h(TrendCell, { comps, trend: computeTrend(comps), open, controls: "comp-drawer-7", onToggle: () => {} }));
  it("button with aria-expanded / aria-controls / title", () => {
    const html = render([comp(110, "2026-01-01"), comp(120, "2026-02-01")], true);
    expect(html).toMatch(/^<button/);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-controls="comp-drawer-7"');
    expect(html).toMatch(/title="[^"]*first comp[^"]*"/);
    expect(html).toContain("▲ +9.1%");
    expect(html).toContain("text-pos");
    expect(html).toContain("h-[26px] w-[72px]");
    const closed = render([comp(1, "2026-01-01")]);
    expect(closed).toContain('aria-expanded="false"');
    // aria-controls only while the drawer it names is in the DOM.
    expect(closed).not.toContain("aria-controls");
  });
  it("1 comp / 0 comps / down", () => {
    expect(render([comp(5, "2026-01-01")])).toContain("1 comp");
    expect(render([])).toContain(">—<");
    const down = render([comp(395, "2026-01-01"), comp(375, "2026-02-01")]);
    expect(down).toContain("▼ -5.1%");
    expect(down).toContain("text-neg");
  });
});

describe("CompLog", () => {
  it("header count, newest first, — for null max / note, safe links only", () => {
    const rows = [
      comp(200, "2026-12-01", { notes: "oldest note" }),
      comp(250, "2026-12-20", { source: "pricecharting", max_buy_price: 175, source_url: "https://www.pricecharting.com/x" }),
      comp(230, "2026-12-10", { source: "evil", source_url: "javascript:alert(1)" }),
    ];
    const html = renderToStaticMarkup(h(CompLog, { comps: rows }));
    expect(html).toMatch(/Comp history \(3\)/i);
    expect(ascending(order(html, ["2026-12-20", "2026-12-10", "2026-12-01"]))).toBe(true);
    expect(html).toContain('href="https://www.pricecharting.com/x"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).not.toContain("javascript:");
    expect(html).toMatch(/<span[^>]*>evil<\/span>/);
    expect(html).toContain("$175.00");
    expect(html).toContain('title="oldest note"');
    // Two null max_buy cells and two null notes -> four em dashes
    expect((html.match(/>—</g) ?? []).length).toBe(4);
  });
  it("empty state", () => {
    const html = renderToStaticMarkup(h(CompLog, { comps: [] }));
    expect(html).toMatch(/Comp history \(0\)/i);
    expect(html).toContain("Nothing logged yet.");
    expect(html).not.toContain("<table");
  });
});

describe("shared", () => {
  it("SourcePill / DeltaBadge / helpers", () => {
    expect(renderToStaticMarkup(h(SourcePill, { source: null, href: null }))).toContain(">—<");
    expect(renderToStaticMarkup(h(SourcePill, { source: null, href: "https://x.com" }))).toMatch(/<a [^>]*href="https:\/\/x.com"[^>]*>link<\/a>/);
    expect(renderToStaticMarkup(h(DeltaBadge, { trend: computeTrend([]) }))).toContain("text-ink-muted");
    expect([toneClass("pos"), toneClass("neg"), toneClass("muted")]).toEqual(["text-pos", "text-neg", "text-ink-muted"]);
    expect(wholeUsd(237.4)).toBe("$237");
    expect(wholeUsd(1234.6)).toBe("$1,235");
  });
});

describe("CompTrendChart", () => {
  it("empty state", () => {
    expect(renderToStaticMarkup(h(CompTrendChart, { comps: [], maxAllIn: 100, className: "h-[150px]" }))).toContain("No comps logged yet.");
  });
  it("one comp caption", () => {
    const html = renderToStaticMarkup(h(CompTrendChart, { comps: [comp(5, "2026-01-01")], maxAllIn: null, className: "h-[150px]" }));
    expect(html).toContain("1 comp logged — add another to plot trend");
    expect(html).toContain("h-[150px]");
  });
  it("no caption with 2+ comps", () => {
    const html = renderToStaticMarkup(h(CompTrendChart, { comps: [comp(5, "2026-01-01"), comp(6, "2026-01-02")], maxAllIn: 4, className: "h-[150px]" }));
    expect(html).not.toContain("add another to plot trend");
  });
});

describe("MobilePriceTrend", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => comp(100 + i, `2026-01-${String(i + 1).padStart(2, "0")}`));
  it("PRICE TREND heading, latest 5 + Show all (N) when N > 5", () => {
    const html = renderToStaticMarkup(h(MobilePriceTrend, { comps: many(7), maxAllIn: 90 }));
    expect(html).toMatch(/Price trend/i);
    expect(html).toContain("Show all (7)");
    expect(html).toContain('aria-expanded="false"');
    expect((html.match(/<li /g) ?? []).length).toBe(5);
    for (const d of ["2026-01-07", "2026-01-03"]) expect(html).toContain(d);
    for (const d of ["2026-01-02", "2026-01-01"]) expect(html).not.toContain(d);
    expect(ascending(order(html, ["2026-01-07", "2026-01-06", "2026-01-05", "2026-01-04", "2026-01-03"]))).toBe(true);
    expect(html).toContain("▲ +6.0%");
  });
  it("no toggle when N <= 5", () => {
    for (const n of [0, 1, 5]) {
      const html = renderToStaticMarkup(h(MobilePriceTrend, { comps: many(n), maxAllIn: null }));
      expect(html).not.toContain("Show all");
      expect((html.match(/<li /g) ?? []).length).toBe(n);
    }
  });
  it("max then + safe source link + notes", () => {
    const html = renderToStaticMarkup(h(MobilePriceTrend, { comps: [
      comp(250, "2026-12-20", { max_buy_price: 175.4, source: "pricecharting", source_url: "https://pc.com/a", notes: "n1" }),
      comp(240, "2026-12-19", { source: null, source_url: "javascript:alert(1)" }),
    ], maxAllIn: 175 }));
    expect(html).toContain("max $175");
    expect(html).toContain('href="https://pc.com/a"');
    expect(html).not.toContain("javascript:");
    expect(html).toContain("n1");
  });
});

const rowProps = (comps: CompPoint[]) => ({
  id: 7, title: "Ohtani 2018 Bowman #49 PSA 10", latestComp: comps[0]?.price ?? null, compAgeDays: 3, isStale: false,
  maxAllIn: 276, isManual: false, notes: null, soldUrl: "https://ebay.com/sold", searchUrl: "https://ebay.com/s",
  pointUrl: "https://130point.com/x", comps,
});

describe("BuyingTargetCard (mobile)", () => {
  it("collapsed by default, no sparkline, no chip with < 2 comps", () => {
    for (const comps of [[], [comp(5, "2026-01-01")]]) {
      const html = renderToStaticMarkup(h(BuyingTargetCard, rowProps(comps)));
      expect(html).toContain('aria-expanded="false"');
      expect(html).not.toContain("w-[72px]");
      expect(html).not.toContain("1 comp");
      expect(html).not.toMatch(/Price trend/i);
      expect(html).toContain("Ohtani 2018 Bowman #49 PSA 10");
    }
  });
  it("delta chip with >= 2 comps", () => {
    const html = renderToStaticMarkup(h(BuyingTargetCard, rowProps([comp(120, "2026-02-01"), comp(110, "2026-01-01")])));
    expect(html).toContain("▲ +9.1%");
    expect(html).not.toContain("w-[72px]");
  });
});

describe("BuyingTable (desktop)", () => {
  it("6 header columns in order, drawers closed by default", () => {
    const rows = [
      { ...rowProps([comp(120, "2026-02-01"), comp(110, "2026-01-01")]), id: 7 },
      { ...rowProps([]), id: 8, title: "Other", maxAllIn: null, isManual: true },
    ];
    const html = renderToStaticMarkup(h(BuyingTable, { rows }));
    const ths = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    expect(ths).toEqual(["Card", "Comp", "Trend", "Target price", "Recent sales", "Listings"]);
    expect(html).not.toContain('id="comp-drawer-7"');
    // Drawers closed -> no aria-controls pointing at absent ids.
    expect(html).not.toContain("aria-controls");
    expect(html).toContain("$276.00");
    expect(html).toContain(">manual<");
    expect(html).toContain("▲ +9.1%");
    // Comp age line is the drawer toggle on desktop.
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>3d old/);
  });
});

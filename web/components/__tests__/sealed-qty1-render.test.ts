import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SealedViewUnit } from "@/lib/sealedView";

// Behaviour check (rendered, not source-matched): a qty-1 sealed group renders
// with the same collapsible lot-card markup as a qty>1 lot, collapsed by
// default, GAP in the collapsed row, no "× 1" and no standalone unit card.
// Node env, no DOM: server-render to a string and inspect it.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("@/components/SealedEditor", () => ({ default: () => null }));

const { default: SealedInventory } = await import("../SealedInventory");

let nextId = 1;
const unit = (o: Partial<SealedViewUnit>): SealedViewUnit => ({
  id: nextId++,
  lot_id: null,
  product_name: "",
  year: "2025",
  manufacturer: "Panini",
  sport: "Basketball",
  product_type: "hobby",
  category: "business",
  intent: "hold",
  status: "held",
  acquisition_cost: 10000,
  acquired_on: "2026-11-01",
  est_value: 12500,
  est_value_source: null,
  est_valued_on: null,
  location: null,
  notes: null,
  list_price: null,
  list_channel: null,
  listed_on: null,
  sale_transaction_id: null,
  exited_on: null,
  opened_on: null,
  product_key: "",
  hide_stock_image: false,
  ...o,
});

const ONE = "Solo Prizm Hobby";
const TWO = "Pair Select Blaster";
const one = unit({ lot_id: "lot-one", product_name: ONE, product_type: "hobby" });
const noLot = unit({ product_name: "Lotless Mosaic Mega", product_type: "mega", est_value: 9000 });
const pair = [
  unit({ lot_id: "lot-two", product_name: TWO, product_type: "blaster", est_value: 11000 }),
  unit({ lot_id: "lot-two", product_name: TWO, product_type: "blaster", est_value: 11000 }),
];

const html = renderToStaticMarkup(createElement(SealedInventory, { units: [one, noLot, ...pair] }));
const [desktop, mobile] = html.split('class="sm-only sl-list"');

/** One group's markup: from its header up to the next group's header. */
function section(markup: string, start: string, name: string): string {
  const parts = markup.split(start).filter((p) => p.includes(name));
  expect(parts).toHaveLength(1);
  return parts[0];
}
const card = (name: string) => section(mobile, '<div class="sl-mlot', name);
const body = (name: string) => {
  // Header <tbody> + the unit <tbody> that follows it.
  const i = desktop.indexOf(`>${name}`);
  const start = desktop.lastIndexOf("<tbody", i);
  const end = desktop.indexOf("</tbody>", desktop.indexOf("</tbody>", i) + 1);
  return desktop.slice(start, end);
};

describe("qty-1 sealed group renders like a lot", () => {
  it("no standalone unit card / row anywhere", () => {
    expect(html).not.toContain("standalone");
    expect(html).not.toContain("sl-single");
    // 3 groups, each with a lot header in both layouts.
    expect(desktop.match(/data-sealed-row="lot"/g)).toHaveLength(3);
    expect(mobile.match(/data-sealed-row="lot"/g)).toHaveLength(3);
  });

  it("390: same lot card as a qty>1 lot, collapsed, GAP shown, no × N", () => {
    for (const name of [ONE, "Lotless Mosaic Mega"]) {
      const c = card(name);
      expect(c).toContain('data-sealed-row="lot"');
      expect(c).toContain('class="sl-mgh" aria-expanded="false"');
      expect(c).toContain('data-sealed-chevron=""');
      expect(c).toContain("sl-chev sl-shut");
      expect(c).toContain('data-sealed-thumb=""');
      expect(c).not.toContain("sl-x");
      expect(c).not.toContain("× 1");
      // The body (COST · EST line + unit card) is there but hidden.
      expect(c).toMatch(/<div id="[^"]+" hidden="">\s*<p class="sl-mlm">/);
      expect(c).toContain('data-sealed-row="unit"');
    }
    expect(card(ONE)).toMatch(/class="sl-m text-pos">GAP \+?\$25\.00</);
    expect(card("Lotless Mosaic Mega")).toMatch(/class="sl-m text-neg">GAP [−-]\$10\.00</);
    // Header pencil = the combined form's; no unit pencil on the only unit.
    expect(card(ONE)).toContain(`data-testid="lot-pencil-lot-one"`);
    expect(card(ONE)).not.toContain("unit-pencil-");
    expect(card("Lotless Mosaic Mega")).toContain(`data-testid="lot-pencil-${noLot.id}"`);
  });

  it("390: the qty>1 lot keeps its × N and starts collapsed too (Johnny, Dec 14 2026)", () => {
    const c = card(TWO);
    expect(c).toContain('class="sl-mgh" aria-expanded="false"');
    expect(c).toContain("sl-chev sl-shut");
    expect(c).toContain(`${TWO} <span class="sl-x">× 2</span>`);
    expect(c).toMatch(/<div id="[^"]+" hidden="">\s*<p class="sl-mlm">/);
    expect(c.match(/data-testid="unit-pencil-/g)).toHaveLength(2);
  });

  it("expand still wired: every toggle's aria-controls names a hidden body, and clicks flip the group", () => {
    // Markup: each collapsed toggle (mobile title button, desktop chevron)
    // controls a body that exists and is hidden.
    for (const m of [mobile, desktop]) {
      const ids = [
        ...m.matchAll(/(?:class="sl-mgh"|data-sealed-chevron="") aria-expanded="(\w+)" aria-controls="([^"]+)"/g),
      ].map((x) => {
        expect(x[1]).toBe("false");
        return x[2];
      });
      expect(ids).toHaveLength(3);
      for (const id of ids) expect(m).toContain(`id="${id}" hidden=""`);
    }
    // Click handler (no DOM in this suite, so checked at source): both toggle
    // buttons call onToggle, which flips that group's entry in openMap,
    // seeded from defaultOpen.
    const src = readFileSync(fileURLToPath(new URL("../SealedInventory.tsx", import.meta.url)), "utf8");
    expect(src).toContain("const isOpen = (g: SealedGroup) => openMap[g.key] ?? g.defaultOpen;");
    expect(src).toContain("setOpenMap((m) => ({ ...m, [g.key]: !isOpen(g) }))");
    expect(src).toMatch(/className="sl-mgh" aria-expanded=\{open\} aria-controls=\{id\} onClick=\{onToggle\}/);
    expect(src.match(/onToggle=\{\(\) => toggle\(g\)\}/g)).toHaveLength(2);
    expect(src).toMatch(/<Chevron[^>]*onClick=\{onToggle\}/);
  });

  it("1280: qty 1 is a lot header (chevron collapsed, thumb, LotMoney gap), unit row hidden", () => {
    const b = body(ONE);
    expect(b).toContain('<tr class="sl-gh" data-sealed-row="lot">');
    expect(b).toMatch(/data-sealed-chevron="" aria-expanded="false"[^>]*aria-label="Expand Solo Prizm Hobby"/);
    expect(b).toContain('data-sealed-thumb=""');
    expect(b).toContain('class="sl-lotm"');
    expect(b).toMatch(/<small>Gap<\/small> <span class="text-pos">\+?\$25\.00/);
    expect(b).not.toContain("sl-x");
    expect(b).toMatch(/<tbody id="[^"]+" hidden=""><tr class="sl-u" data-sealed-row="unit">/);
    expect(b).not.toContain("unit-pencil-");
    // The x2 lot starts collapsed too, its unit rows hidden.
    expect(body(TWO)).toMatch(/aria-expanded="false"[^>]*aria-label="Expand Pair Select Blaster"/);
    expect(body(TWO)).toMatch(/<tbody id="[^"]+" hidden=""><tr class="sl-u" data-sealed-row="unit">/);
  });
});

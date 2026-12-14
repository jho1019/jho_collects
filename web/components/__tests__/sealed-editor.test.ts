import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Sealed add / edit drawer wiring, checked at source level (the unit suite
// runs in node, no DOM). Form behaviour lives in lib/__tests__/sealedForm.test.ts.
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

describe("sealed editor wiring", () => {
  const ed = read("../SealedEditor.tsx");
  const tab = read("../SealedInventory.tsx");
  const css = read("../../app/(app)/inventory/sealed.css");
  const page = read("../../app/(app)/inventory/page.tsx");

  it("stable test ids for the Playwright run", () => {
    for (const id of [
      'data-testid="sealed-editor"',
      'data-testid="sealed-editor-save"',
      'data-testid="sealed-editor-error-summary"',
      'data-testid="sealed-delete"',
      'data-testid="sealed-delete-confirm"',
      'data-testid="sealed-qty-input"',
    ]) {
      expect(ed).toContain(id);
    }
    expect(tab).toContain('data-testid="add-sealed-button"');
    expect(tab).toContain("testId={`unit-pencil-${u.id}`}");
    expect(tab).toContain("testId={`lot-pencil-${g.lot_id ?? g.rows[0].id}`}");
  });

  it("layout hooks for the Playwright alignment run (1280 table + 390 cards)", () => {
    expect(tab.match(/data-sealed-row="lot"/g)).toHaveLength(2); // <tr> + 390 header
    expect(tab.match(/data-sealed-row=\{single \? "standalone" : "unit"\}/g)).toHaveLength(2); // <tr> + 390 card
    expect(tab.match(/data-sealed-title=""/g)).toHaveLength(4);
    expect(tab.match(/data-sealed-chevron=""/g)).toHaveLength(2);
    expect(tab).toContain('data-sealed-edit=""');
    expect(tab).toContain('data-sealed-unit-header=""');
    expect(ed).toContain('data-sealed-lot-summary=""');
    expect(ed).toContain('data-sealed-lot-meta=""');
  });

  it("1280: lot-header pencil lives in the far-right 44px column, not beside the chevron", () => {
    const lot = tab.slice(tab.indexOf("function LotBody("), tab.indexOf("function editUnit("));
    expect(lot).toContain("<td colSpan={8}>");
    expect(lot.indexOf('<td className="se-pen-td">')).toBeGreaterThan(lot.indexOf("<LotMoney g={g} />"));
    expect(css).toMatch(/\.sl-tb td\.se-pen-td, \.sl-tb th\.se-pen-th \{ width: 44px; min-width: 44px; padding: 0;/);
    expect(css).toContain(".sl-tb th.sl-uh { padding-left: 36px; }");
    expect(css).toContain(".sl-gut { flex: none; width: 28px; margin-right: 8px;");
    expect(tab).toContain('<span className="sl-gut" aria-hidden="true" />');
  });

  it("unit-edit lot summary: Edit lot shares only the title line; CSS middot before lot total only when paid, hidden <700px", () => {
    const sum = ed.slice(ed.indexOf("const unitSummary"), ed.indexOf("const deleteBlock"));
    expect(sum.indexOf("se-lot-edit")).toBeLessThan(sum.indexOf("data-sealed-lot-meta"));
    // No literal dot in markup: it is a CSS pseudo-element with empty alt text.
    expect(sum).not.toContain("·");
    expect(sum).toContain('paid.paid ? "se-lot-total se-lot-total--dot" : "se-lot-total"');
    expect(css).not.toContain(".se-lot-dot");
    expect(css).toContain('.se-lot-total--dot::before { content: "·"; content: "·" / ""; margin-right: 8px; }');
    expect(css).toContain(
      "@media (max-width: 699.98px) {\n  .se-lot-total { flex-basis: 100%; }\n  .se-lot-total--dot::before { display: none; }\n}",
    );
  });

  it("validation goes through lib (no rules in the component)", () => {
    expect(ed).toContain("checkForm(payMode, v, base, pacificToday(), { units, unit })");
    expect(ed).not.toMatch(/validateSealed(Add|UnitPatch|LotPatch)\(/);
    expect(ed).toContain("onBlurCapture={onBlurCapture}");
  });

  it("dialog: focus trap, Escape, restore focus, guarded close", () => {
    expect(ed).toContain('role="dialog"');
    expect(ed).toContain('aria-modal="true"');
    expect(ed).toContain('if (e.key !== "Tab" || !panel) return;');
    expect(ed).toContain("opener?.focus?.();");
    expect(ed).toContain("if (dirtyRef.current) setConfirming(\"close\");");
    expect(ed).toContain("Discard changes?");
    expect(ed).toContain("window.visualViewport");
  });

  it("errors: aria wiring, summary live region, server banner keeps the drawer", () => {
    expect(ed).toContain('"aria-invalid": true as const, "aria-describedby": `${fid(k)}-err`');
    expect(ed).toContain('aria-live="assertive"');
    expect(ed).toContain("Couldn't save. Your changes are still here.");
    expect(ed).toContain("Retry");
    expect(css).toContain('.se .field[aria-invalid="true"] { border: 1.5px solid var(--color-neg); }');
    expect(css).toMatch(/\.se-sum \{[^}]*12px var\(--font-mono\)[^}]*var\(--color-neg\)/);
  });

  it("shell sizes: 480px drawer, 92vh sheet with 16px radius below 700px", () => {
    expect(css).toMatch(/\.se-panel \{[^}]*width: 480px/);
    expect(css).toMatch(/height: 92vh; height: 92dvh;[^}]*border-radius: 16px 16px 0 0/);
    expect(css).toContain(".se-slide { animation: se-slide 150ms ease-out; }");
  });

  it("money inputs are decimal text; dates native with no future", () => {
    expect(ed).toContain('inputMode="decimal"');
    expect(ed).not.toContain('type="number"');
    expect(ed).toContain('type="date"');
    expect(ed).toContain("max={today}");
  });

  it("page passes the tab row and location list in", () => {
    expect(page).toContain("<SealedInventory units={units} missingEst={missingEst} tabs={tabs} locations={locations} photos={photos} />");
    expect(page).toContain('supabase.from("inventory_locations").select("name")');
  });
});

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

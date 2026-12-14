import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Card editor wiring on /inventory, checked at source level (the unit suite
// runs in node, no DOM). Behaviour rules live in lib/__tests__/cardEdit.test.ts.
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

describe("card editor wiring", () => {
  const inv = read("../CardInventory.tsx");
  const ed = read("../CardEditor.tsx");
  const actions = read("../../app/(app)/inventory/actions.ts");
  const page = read("../../app/(app)/inventory/page.tsx");
  const css = read("../../app/globals.css");

  it("every row has a 44px pencil button in a last sr-only Edit column", () => {
    expect(inv).toContain('<span className="sr-only">Edit</span>');
    expect(inv).toContain("aria-label={`Edit ${c.title}`}");
    expect(inv).toMatch(/aria-label=\{`Edit \$\{c\.title\}`\}[\s\S]{0,200}size-11/);
    expect(inv).toContain("onClick={() => openEditor(c)}");
    expect(inv).toContain("colSpan={7}");
  });

  it("needs cost / needs price chips open the editor on their field", () => {
    expect(inv).not.toContain(">no cost<");
    expect(inv).toContain('onClick={() => openEditor(c, "acquisition_cost")}');
    expect(inv).toContain('onClick={() => openEditor(c, "est_value")}');
    expect(inv).toContain('className="tg tg-amber tg-btn"');
    expect(inv).toContain("needs cost");
    expect(inv).toContain("needs price");
    expect(css).toMatch(/\.tg-btn::before \{ content: ""; position: absolute; inset: -14px -4px; \}/);
    // The chip's field gets focus once the wrapper has moved focus in.
    expect(ed).toContain("document.getElementById(`${uid}-${focus}`)?.focus()");
  });

  it("one form, sheet below 900px and drawer above, chosen by matchMedia", () => {
    expect(ed).toContain('const DESKTOP_QUERY = "(min-width: 900px)";');
    expect(ed).toContain("useSyncExternalStore(");
    expect(ed).toMatch(/isDesktop \? \(\s*<Drawer title="Edit card" onClose=\{requestClose\}>\s*\{form\}/);
    expect(ed).toContain('<BottomSheet title="Edit card" onClose={requestClose}>');
    expect(ed.match(/<form\b/g)).toHaveLength(1);
    expect(ed).toContain("w-[480px]");
    expect(ed).toContain('role="dialog"');
    expect(ed).toContain('aria-modal="true"');
    expect(ed).toContain("border-l border-line bg-board");
    expect(ed).toContain('if (e.key === "Escape") onClose();');
    expect(ed).toContain("opener?.focus?.();");
  });

  it("Save is disabled until dirty and while pending; Saved toast; discard confirm", () => {
    expect(ed).toContain("disabled={!dirty || pending}");
    expect(ed).toContain("aria-busy={pending}");
    expect(ed).toContain("if (!dirty || pending) return;");
    expect(ed).toContain('role="status"');
    expect(ed).toContain('{toast ? "Saved" : ""}');
    expect(ed).toContain("setTimeout(() => setToast(false), 2000)");
    expect(ed).toContain("Discard changes?");
    expect(ed).toContain("Keep editing");
    expect(ed).toContain("if (dirtyRef.current) setConfirming(true);");
  });

  it("errors are wired to their field", () => {
    expect(ed).toContain('"aria-invalid": true as const, "aria-describedby": `${fid(k)}-err`');
    expect(ed).toContain("if (DETAIL_FIELDS.some((k) => errs[k])) setDetailsOpen(true);");
  });

  it("money fields are decimal text inputs; PC reason copy; intent forced off for PC", () => {
    expect(ed).toContain('inputMode="decimal"');
    expect(ed).not.toContain('type="number"');
    expect(ed).toContain("{PC_STATUS_REASON}");
    expect(read("../../lib/cardEdit.ts")).toContain(
      "Listed or sold cards can't be personal collection. Change status first.",
    );
    expect(ed).toContain('setValues((prev) => ({ ...prev, category: "pc", intent: "" }));');
    expect(ed).toContain("disabled={isPc}");
  });

  it("Location: (none) first, + Add spot last, ✓ named Add spot (shared LocationPicker)", () => {
    const lp = read("../LocationPicker.tsx");
    expect(ed).toContain("<LocationPicker");
    const sel = lp.slice(lp.indexOf("<select"), lp.indexOf("</select>"));
    expect(sel.indexOf('<option value="">{noneLabel}</option>')).toBeGreaterThan(-1);
    expect(lp).toContain('noneLabel = "(none)"');
    const options = [...sel.matchAll(/<option[^>]*>[^<]*<\/option>/g)].map((m) => m[0]);
    expect(options[0]).toContain("{noneLabel}");
    expect(options.at(-1)).toBe("<option value={ADD_SPOT}>+ Add spot</option>");
    expect(lp).toContain('aria-label="Add spot"');
    expect(lp).toContain("e.stopPropagation();");
  });

  it("page loads spots tolerant of a missing table and passes them in", () => {
    expect(page).toContain('supabase.from("inventory_locations").select("name")');
    expect(page).toContain("locationOptions(");
    expect(page).toContain("locations={locations}");
    expect(page).toContain(".select(CARD_COLUMNS)");
  });

  it('actions.ts is "use server", exports only async functions, no service role', () => {
    expect(actions.startsWith('"use server";')).toBe(true);
    const exports = [...actions.matchAll(/^export\s+(.*)$/gm)].map((m) => m[1]);
    expect(exports.length).toBe(2);
    for (const e of exports) expect(e).toMatch(/^async function (updateCard|addLocation)\(/);
    const code = actions.replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/service[_-]?role|SUPABASE_SERVICE|supabase\/admin|createAdminClient/i);
    expect(actions).toContain('import { createClient } from "@/lib/supabase/server";');
    expect(actions).toContain("supabase.auth.getUser()");
    expect(actions).toContain('{ ok: false, error: "Sign in again." }');
    expect(actions).toContain('.eq("id", id)');
    expect(actions).toContain('revalidatePath("/inventory");');
  });
});

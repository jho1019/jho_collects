import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SEALED_HREF, SEALED_MISSING_EST_HREF } from "@/lib/sealedView";

// Sealed spec wiring, checked at source level (the unit suite has no DOM).
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

describe("sealed wiring", () => {
  const board = read("../dashboard/InventoryBoard.tsx");
  const sealedBoard = read("../dashboard/SealedBoard.tsx");
  const score = read("../dashboard/Scoreboard.tsx");
  const dash = read("../../app/(app)/dashboard/page.tsx");
  const tab = read("../SealedInventory.tsx");
  const css = read("../../app/globals.css");

  it("links: tab, missing-est chip", () => {
    expect(SEALED_HREF).toBe("/inventory?view=sealed");
    expect(SEALED_MISSING_EST_HREF).toBe("/inventory?view=sealed&est=missing");
    expect(board).toContain('k === "sealed" ? SEALED_HREF');
    expect(sealedBoard).toContain("href={SEALED_MISSING_EST_HREF}");
    expect(sealedBoard).toContain("href={SEALED_HREF}");
    expect(sealedBoard).toContain("missing est. →");
  });

  it("Sealed segment is violet; cost / gap / at-cost copy comes from the model helpers", () => {
    expect(board).toContain('sealed: "var(--color-sealed)"');
    expect(board).toContain("{costItems}");
    expect(board).toContain("{gapItemsText(m.gap)}");
    expect(board).toContain("<span>{sealedSegmentSub(sl)}</span>");
    expect(board).toContain("sealedAtCostNote(m.sealed)");
    expect(board).not.toContain("missing est.");
    expect(css).toMatch(/--color-sealed:\s+#b892ff/);
    expect(css).toContain("--color-sealed: #6c3fd1;");
  });

  it("sealed loads in its own try/catch and logs the message only", () => {
    expect(dash).toContain("loadSealedBoard(await client)");
    expect(dash).toContain('console.error("dashboard: sealed failed:", err instanceof Error ? err.message : "unknown error")');
    expect(dash).toContain("sealedUnits ?? []");
  });

  it("Sealed board sits directly under the hero row and is hidden with no held units", () => {
    expect(score).toContain("sealed && sealed.units > 0 ? <SealedBoard model={sealed} /> : null");
    const afterRow = score.slice(score.indexOf("{invBoard}\n      </div>"));
    expect(afterRow.indexOf("{sealedBoard}")).toBeLessThan(afterRow.indexOf("sb-lsb"));
  });

  it("Est: opened / sold with no est is the muted dash; held / listed keep the chip", () => {
    expect(tab).toContain(
      'return isSealedHeld(u) ? <span className="sl-noest">no est.</span> : <span className="text-ink-muted">—</span>;',
    );
  });

  it("Sealed board legend: keys from sealedLegendKeys, wrapping between keys", () => {
    expect(sealedBoard).toContain("sealedLegendKeys(m).map");
    const dcss = read("../../app/(app)/dashboard/dashboard.css");
    expect(dcss).toContain(".sb-slkeys > span { white-space: nowrap; }");
    expect(dcss).not.toMatch(/\.sb-slleg[^{]*\{[^}]*(text-overflow|white-space:\s*nowrap)/);
  });

  it("the Sealed tab writes only through SealedEditor's server actions", () => {
    for (const src of [tab, sealedBoard]) {
      expect(src).not.toMatch(/\.(insert|update|upsert|delete)\(/);
      expect(src).not.toContain("use server");
      expect(src).not.toContain("CardEditor");
    }
    expect(sealedBoard).not.toContain("SealedEditor");
    expect(tab).toContain("<SealedEditor");
    expect(tab).toContain("No sealed yet");
    expect(tab).toContain("Sealed boxes and packs you track will show here.");
    expect(tab).toContain("Nothing sealed matches these filters");
    expect(tab).toContain("Clear filters");
  });
});

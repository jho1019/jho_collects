import { describe, expect, it } from "vitest";
import { sealedProductKey } from "@/lib/sealed-images/key";

// Mirrors sealed_product_key(text) in schema/034. Parity against the real
// function is checked by scripts/sealed-images-verify.ts and
// scripts/sealed-images-sql-check.mjs; these pin the rule itself.
describe("sealedProductKey", () => {
  it("trims, collapses whitespace runs, lower-cases", () => {
    expect(sealedProductKey("  2025-26 Panini  Prizm   Basketball Hobby Box ")).toBe("2025-26 panini prizm basketball hobby box");
  });

  it("keeps accents, lower-casing them", () => {
    expect(sealedProductKey("POKÉMON TCG: 30th Celebration")).toBe("pokémon tcg: 30th celebration");
    expect(sealedProductKey("Pokémon")).toBe(sealedProductKey("POKÉMON"));
  });

  it("tabs / newlines / NBSP inside collapse to one space", () => {
    expect(sealedProductKey("Topps\tChrome\n\nHanger Pack")).toBe("topps chrome hanger pack");
  });

  it("btrim strips only spaces, like Postgres: a leading tab becomes a leading space", () => {
    expect(sealedProductKey("\tBowman")).toBe(" bowman");
    expect(sealedProductKey(" \t Bowman")).toBe(" bowman");
  });

  it("matches Postgres' \\s set: U+001C and U+0085 collapse, U+FEFF and U+200B do not", () => {
    expect(sealedProductKey("a\u001cb\u0085c")).toBe("a b c");
    expect(sealedProductKey("a﻿b​c")).toBe("a﻿b​c");
  });

  it("is idempotent, and blank becomes empty", () => {
    const k = sealedProductKey("  Mixed   CASE  ");
    expect(sealedProductKey(k)).toBe(k);
    expect(sealedProductKey("    ")).toBe("");
  });

  it("final sigma and ß follow ICU lower()", () => {
    expect(sealedProductKey("ΟΔΟΣ Σ")).toBe("οδος σ");
    expect(sealedProductKey("STRAẞE")).toBe("straße");
  });
});

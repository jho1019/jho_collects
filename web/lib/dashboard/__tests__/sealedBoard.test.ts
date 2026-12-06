import { describe, expect, it } from "vitest";
import { buildSealedBoard, type SealedBoardUnit } from "../sealedBoard";
import { normalizeSealedBoardUnit } from "../load";

let nextId = 1;
const u = (o: Partial<SealedBoardUnit> = {}): SealedBoardUnit => ({
  id: nextId++,
  status: "held",
  category: "business",
  intent: null,
  acquisition_cost: null,
  est_value: null,
  ...o,
});

describe("buildSealedBoard", () => {
  it("held = held + listed; sold / opened ignored", () => {
    const m = buildSealedBoard([
      u({ acquisition_cost: 1000, est_value: 1200 }),
      u({ status: "listed", acquisition_cost: 2000, est_value: 2500 }),
      u({ status: "sold", acquisition_cost: 9000, est_value: 9000 }),
      u({ status: "opened", acquisition_cost: 9000, est_value: 9000 }),
    ]);
    expect(m.units).toBe(2);
    expect(m.costCents).toBe(3000);
    expect(m.estCents).toBe(3700);
    expect(m.unrealized).toEqual({ cents: 700, units: 2, costCents: 3000, pct: 700 / 3000 });
    expect(m.missingEst).toBe(0);
  });

  it("missing est never reads as a loss: unrealized only over units with est", () => {
    const m = buildSealedBoard([
      u({ acquisition_cost: 10000, est_value: 12000 }),
      u({ acquisition_cost: 50000 }), // no est: in COST BASIS, not in EST / UNREALIZED
    ]);
    expect(m.costCents).toBe(60000);
    expect(m.estCents).toBe(12000);
    expect(m.unrealized).toMatchObject({ cents: 2000, units: 1, costCents: 10000 });
    expect(m.unrealized!.pct).toBeCloseTo(0.2, 10);
    expect(m.missingEst).toBe(1);
  });

  it("est with null cost counts in EST but is excluded from both sides of UNREALIZED", () => {
    const m = buildSealedBoard([
      u({ acquisition_cost: 1000, est_value: 900 }), // −1.00
      u({ est_value: 50000 }), // no cost: never compared as $0
    ]);
    expect(m.estCents).toBe(50900);
    expect(m.unrealized).toEqual({ cents: -100, units: 1, costCents: 1000, pct: -0.1 });
  });

  it("all held units missing est: EST and UNREALIZED are null (rendered '—'), chip counts them", () => {
    const m = buildSealedBoard([u({ acquisition_cost: 1000 }), u({ status: "listed" })]);
    expect(m.estCents).toBeNull();
    expect(m.unrealized).toBeNull();
    expect(m.missingEst).toBe(2);
  });

  it("est but no cost anywhere: unrealized null, pct never divides by zero", () => {
    const m = buildSealedBoard([u({ est_value: 500 })]);
    expect(m.unrealized).toBeNull();
    const z = buildSealedBoard([u({ est_value: 500, acquisition_cost: 0 })]);
    expect(z.unrealized).toEqual({ cents: 500, units: 1, costCents: 0, pct: null });
  });

  it("split bar: hold / sell / unset sized by est, falling back to cost; pc lands in unset", () => {
    const m = buildSealedBoard([
      u({ intent: "hold", est_value: 6000 }),
      u({ intent: "sell", acquisition_cost: 3000 }), // no est -> cost
      u({ category: "pc", intent: null, est_value: 1000 }), // pc: unset
      u({ intent: "sell" }), // neither -> 0
    ]);
    const by = Object.fromEntries(m.split.map((s) => [s.key, s]));
    expect(by.hold).toMatchObject({ valueCents: 6000, units: 1 });
    expect(by.sell).toMatchObject({ valueCents: 3000, units: 2 });
    expect(by.unset).toMatchObject({ valueCents: 1000, units: 1 });
    expect(m.split.reduce((s, x) => s + x.widthPct, 0)).toBeCloseTo(100, 6);
    expect(by.hold.widthPct).toBeCloseTo(60, 6);
    expect(m.valueCents).toBe(10000);
    expect(m.units).toBe(4);
  });

  it("pc held units count in the board like any other held unit", () => {
    const m = buildSealedBoard([u({ category: "pc", acquisition_cost: 2000, est_value: 2500 })]);
    expect(m).toMatchObject({ units: 1, costCents: 2000, estCents: 2500 });
  });

  it("zero held units -> units 0 (the board is hidden)", () => {
    const m = buildSealedBoard([u({ status: "sold", est_value: 100 })]);
    expect(m.units).toBe(0);
    expect(m.split.every((s) => s.widthPct === 0)).toBe(true);
  });

  it("is JSON-serializable", () => {
    const m = buildSealedBoard([u({ est_value: 100, acquisition_cost: 50, intent: "hold" })]);
    expect(JSON.parse(JSON.stringify(m))).toEqual(m);
  });
});

describe("normalizeSealedBoardUnit", () => {
  it("numeric strings to cents; null stays null", () => {
    expect(
      normalizeSealedBoardUnit({
        id: "3",
        status: "listed",
        category: "pc",
        intent: null,
        acquisition_cost: "33.33",
        est_value: null,
      }),
    ).toEqual({ id: 3, status: "listed", category: "pc", intent: null, acquisition_cost: 3333, est_value: null });
  });
});

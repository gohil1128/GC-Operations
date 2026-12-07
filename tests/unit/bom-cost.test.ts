import { describe, expect, it } from "vitest";
import { batchCost, lineCost } from "@/lib/bom-cost";

describe("recipe line costing", () => {
  it("converts into the stock unit", () => {
    expect(lineCost({ qty: 250, unit: "g", ingredient: { unit: "kg", avgCostCents: 1000 } }).cents).toBeCloseTo(250);
  });
  it("uses the ingredient's own conversion when the tables cannot", () => {
    const r = lineCost({ qty: 250, unit: "g", ingredient: { unit: "bag", avgCostCents: 600, conversions: [{ fromUnit: "bag", toUnit: "g", factor: 500 }] } });
    expect(r).toEqual({ cents: 300, priced: true });
  });
  it("does not multiply the raw number when units do not convert", () => {
    expect(lineCost({ qty: 250, unit: "ml", ingredient: { unit: "bag", avgCostCents: 600 } })).toEqual({ cents: 0, priced: false });
  });
  it("keeps fractions until the total", () => {
    const b = batchCost(Array.from({ length: 3 }, () => ({ qty: 1, unit: "ea", ingredient: { unit: "ea", avgCostCents: 0.4 } })));
    expect(b.cents).toBeCloseTo(1.2);
    expect(b.unpricedLines).toBe(0);
  });
});

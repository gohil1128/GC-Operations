import { describe, expect, it } from "vitest";
import { depreciationForPeriod, monthsSince } from "@/modules/capital/queries";

const asset = (over = {}) => ({
  purchasePriceCents: 120_000, salvageValueCents: 0, usefulLifeMonths: 12, status: "IN_SERVICE",
  purchaseDate: new Date("2026-01-15T00:00:00Z"), ...over,
}) as Parameters<typeof depreciationForPeriod>[0];

describe("depreciation", () => {
  it("counts calendar months", () => {
    expect(monthsSince(new Date("2026-01-15Z"), new Date("2026-03-15Z"))).toBe(2);
    expect(monthsSince(new Date("2026-01-31Z"), new Date("2026-02-28Z"))).toBe(1);
  });
  it("charges the same for every whole month, February included", () => {
    const feb = depreciationForPeriod(asset(), new Date("2026-02-15Z"), new Date("2026-03-15Z"));
    const mar = depreciationForPeriod(asset(), new Date("2026-03-15Z"), new Date("2026-04-15Z"));
    expect(feb).toBe(10_000);
    expect(mar).toBe(10_000);
  });
  it("reaches the full depreciable amount over the asset's life", () => {
    expect(depreciationForPeriod(asset(), new Date("2020-01-01Z"), new Date("2030-01-01Z"))).toBe(120_000);
  });
});

import { avgCostAfterReversal } from "@/modules/inventory/costing";
describe("removing a received line", () => {
  it("backs the line out of the average", () => {
    // 10 at $1.00, then 10 mistyped at $500.00 → avg $250.50; remove the line → $1.00 again
    expect(avgCostAfterReversal({ currentOnHand: 20, currentAvgCostCents: 25050, removedQty: 10, removedUnitCostCents: 50000 })).toBe(100);
  });
  it("leaves the average alone when nothing would remain", () => {
    expect(avgCostAfterReversal({ currentOnHand: 5, currentAvgCostCents: 300, removedQty: 5, removedUnitCostCents: 300 })).toBe(300);
  });
});

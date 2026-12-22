import { describe, expect, it } from "vitest";
import { toCsv } from "@/lib/csv";
import { formatUnitCost, lineTotalCents, toUnitCents } from "@/lib/money";
import { lastNDays, fmtInstant, isoFromBusinessDay, relativeDay } from "@/lib/date";
import { avgCostAfterReversal, newAvgCostCents } from "@/modules/inventory/costing";
import { foodCost } from "@/modules/recipes/food-cost";
import { eventStatus } from "@/modules/events/status";
import { getWeekStart } from "@/modules/labor/queries";
import { monthlyDepreciationCents, netBookValueCents } from "@/modules/capital/queries";
import type { PnlColumn } from "@/modules/reports/queries";

/* The figures that were wrong, each pinned with the numbers that showed it. */

describe("csv", () => {
  it("keeps negative amounts as numbers and still defuses formulas", () => {
    const out = toCsv([{ a: "-20.00", b: "=1+1", c: "-cmd", d: "+5" }], ["a", "b", "c", "d"]);
    // Quoted because of the escape; the number is bare.
    expect(out.split(/\r?\n/)[1]).toBe(`-20.00,"'=1+1","'-cmd","'+5"`);
  });
});

describe("unit costs under a cent", () => {
  it("prices a gram", () => {
    expect(toUnitCents("0.0123")).toBe(1.23);
    expect(lineTotalCents(1000, toUnitCents("0.0123"))).toBe(1230);
    expect(lineTotalCents(1000, toUnitCents("0.004"))).toBe(400);
    expect(newAvgCostCents({ currentOnHand: 1000, currentAvgCostCents: 1, receivedQty: 1000, receivedUnitCostCents: 2 })).toBe(1.5);
    expect(formatUnitCost(1.23)).toBe("$0.0123");
    expect(formatUnitCost(189)).toBe("$1.89");
  });
  it("puts the average back when the only receipt was a mistake", () => {
    expect(avgCostAfterReversal({ currentOnHand: 10, currentAvgCostCents: 50000, removedQty: 10, removedUnitCostCents: 50000, previousAvgCostCents: 100 })).toBe(100);
  });
});

describe("days where the business is", () => {
  const evening = new Date("2026-12-22T02:00:00Z"); // 8pm Dec 21 in Saskatoon
  it("reads an instant on its own day", () => {
    expect(fmtInstant(evening, "America/Regina")).toBe("Dec 21, 2026, 8:00pm");
    expect(relativeDay(new Date("2026-12-21T15:00:00Z"), "America/Regina", evening)).toBe("Today");
  });
  it("counts back from the business's today", () => {
    const { from, to } = lastNDays(14, "America/Regina");
    expect((to.getTime() - from.getTime()) / 86_400_000).toBe(13);
    expect(isoFromBusinessDay(getWeekStart("2026-12-27"))).toBe("2026-12-21");
    expect(isoFromBusinessDay(getWeekStart("2026-12-21"))).toBe("2026-12-21");
  });
});

describe("recipes", () => {
  const r = { plateCostCents: 960, yieldQty: 12, menuPriceCents: 350, unpricedLines: 0, ingredients: [1] };
  it("shares the batch out before comparing with the price", () => {
    expect(foodCost(r).pct).toBeCloseTo(22.857, 2);
  });
  it("gives no percentage when it would flatter", () => {
    expect(foodCost({ ...r, unpricedLines: 1 })).toMatchObject({ pct: null, why: "Not fully costed" });
    expect(foodCost({ ...r, menuPriceCents: 0 })).toMatchObject({ pct: null, why: "No price" });
    expect(foodCost({ ...r, ingredients: [] })).toMatchObject({ pct: null, why: "No ingredients" });
  });
});

describe("events", () => {
  const day = new Date("2026-12-22T00:00:00Z");
  const e = { startDate: day, endDate: day };
  it("has traded once it has sales, counted transactions or not", () => {
    expect(eventStatus({ txns: 0, netSalesCents: 240000, profitCents: 190000 } as PnlColumn, e, day, 50000)).toBe("profit");
  });
  it("is still upcoming on its own last day", () => {
    expect(eventStatus(null, e, day, 0)).toBe("upcoming");
  });
});

describe("equipment", () => {
  const a = { purchaseDate: new Date("2026-01-15Z"), purchasePriceCents: 120000, salvageValueCents: 0, usefulLifeMonths: 12, status: "IN_SERVICE" };
  it("costs the same every month and nothing once it is sold", () => {
    for (const m of ["02", "03", "04"]) expect(monthlyDepreciationCents(a, new Date(`2026-${m}-20Z`))).toBe(10000);
    expect(netBookValueCents({ ...a, status: "SOLD" }, new Date("2026-06-15Z"))).toBeNull();
    expect(netBookValueCents(a, new Date("2026-07-15Z"))).toBe(60000);
  });
});

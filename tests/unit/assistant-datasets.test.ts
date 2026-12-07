import { describe, expect, it } from "vitest";
import { renderReport, shape } from "@/modules/assistant/shape";

const cols = ["date", "item", "category", "qty", "netSales", "event"];
const rows = [
  { date: "2026-11-02", item: "Premix · Masala", category: "Premix", qty: 3, netSales: "44.97", event: "Night Market" },
  { date: "2026-11-02", item: "Chai", category: "Drinks", qty: 10, netSales: "60.00", event: "Night Market" },
  { date: "2026-12-05", item: "Premix · Masala", category: "Premix", qty: 2, netSales: "29.98", event: "Creatures of Night Market" },
  { date: "2026-12-06", item: "Premix · Rose", category: "Premix", qty: 1, netSales: "15.99", event: "Creatures of Night Market" },
];

describe("shape", () => {
  it("filters by text and totals every matching row", () => {
    const t = shape(cols, rows, { search: "premix" });
    expect(t.rows).toHaveLength(3);
    expect(t.totals).toEqual({ rows: 3, qty: 6, netSales: 90.94 });
  });

  it("filters by date range and event name", () => {
    const t = shape(cols, rows, { from: "2026-12-01", to: "2026-12-31", event: "creatures" });
    expect(t.rows.map((r) => r.item)).toEqual(["Premix · Masala", "Premix · Rose"]);
  });

  it("groups and sorts", () => {
    const t = shape(cols, rows, { search: "premix", group_by: "item", sort_by: "qty" });
    expect(t.columns).toEqual(["item", "rows", "qty", "netSales"]);
    expect(t.rows).toEqual([
      { item: "Premix · Masala", rows: 2, qty: 5, netSales: 74.95 },
      { item: "Premix · Rose", rows: 1, qty: 1, netSales: 15.99 },
    ]);
    expect(t.totals).toEqual({ rows: 3, qty: 6, netSales: 90.94 });
  });

  it("groups by month in date order", () => {
    const t = shape(cols, rows, { group_by: "month" });
    expect(t.rows.map((r) => [r.month, r.netSales])).toEqual([["2026-11", 104.97], ["2026-12", 45.97]]);
  });

  it("does not add up rates", () => {
    const t = shape(["name", "hourlyRate", "cost"], [{ name: "A", hourlyRate: "17.00", cost: "100" }, { name: "B", hourlyRate: "18.00", cost: "50" }], {});
    expect(t.totals).toEqual({ rows: 2, cost: 150 });
  });

  it("rejects an unknown group column", () => {
    expect(() => shape(cols, rows, { group_by: "colour" })).toThrow(/Cannot group/);
  });
});

describe("renderReport", () => {
  it("makes an escaped page and a CSV", () => {
    const t = shape(cols, rows, { search: "premix", group_by: "item" });
    const [page, csv] = renderReport({
      title: "Premix <December>", summary: "Masala leads.", business: "Biz", today: "2026-12-07",
      sections: [{ s: { heading: "By flavour", dataset: "sales-items", search: "premix", group_by: "item" }, t }],
    });
    expect(page.name).toBe("premix-december-2026-12-07.html");
    expect(page.data).toContain("Premix &lt;December&gt;");
    expect(page.data).toContain("Masala leads.");
    expect(csv.data).toContain("By flavour");
    expect(csv.data).toContain("Total");
  });
});

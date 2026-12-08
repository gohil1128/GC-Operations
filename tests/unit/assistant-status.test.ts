import { describe, expect, it } from "vitest";
import { toolStatus } from "@/modules/assistant/status";

describe("toolStatus", () => {
  it("names the dataset a lookup reads", () => {
    expect(toolStatus("query_data", { dataset: "sales-items" }, (k) => (k === "sales-items" ? "Item sales" : undefined))).toBe("Looking up item sales…");
    expect(toolStatus("query_data", { dataset: "cash-counts" })).toBe("Looking up cash counts…");
    expect(toolStatus("query_data", {})).toBe("Looking up the data…");
  });

  it("says Preparing for writes and has a fallback", () => {
    expect(toolStatus("create_invoice", {})).toBe("Preparing the invoice…");
    expect(toolStatus("list_suppliers", {})).toBe("Looking up suppliers…");
    expect(toolStatus("new_tool", {})).toBe("Working…");
  });
});

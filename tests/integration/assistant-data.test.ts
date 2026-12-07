import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import type { Scope } from "@/lib/scope";

// The export builders read the header's event cookie; there is no request here.
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/modules/section-lock/actions", () => ({ isSectionLocked: async () => false }));
const { runTool } = await import("@/modules/assistant/tools");
const { DATASET_KEYS } = await import("@/modules/assistant/datasets");

/*
  The assistant's data tools against a real database: every dataset reads
  without error, answers come from this business only, and a report is made.
*/
const url = process.env.DATABASE_URL ?? "";
const dbName = (() => { try { return decodeURIComponent(new URL(url).pathname.slice(1)); } catch { return ""; } })();
if (!/test/i.test(dbName)) throw new Error(`Refusing to run against database "${dbName}".`);

const db = new PrismaClient();
let scope: Scope;
let ids: { businessId: string; otherBusinessId: string; eventId: string };
const tag = () => Math.random().toString(36).slice(2, 8);
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

beforeAll(async () => { await db.$connect(); });
beforeEach(async () => {
  const t = tag();
  const b = await db.business.create({ data: { name: `Biz ${t}`, currency: "CAD" } });
  const loc = await db.location.create({ data: { businessId: b.id, name: "Stall" } });
  const u = await db.user.create({ data: { email: `o-${t}@test.invalid`, passwordHash: "x", name: "Owner", role: "OWNER", businessId: b.id } });
  const e = await db.event.create({ data: { businessId: b.id, name: "Creatures of Night Market", startDate: day("2026-12-05"), endDate: day("2026-12-06") } });
  await db.salesItem.createMany({ data: [
    { locationId: loc.id, businessDate: day("2026-12-05"), itemName: "Premix · Masala", category: "Premix", qty: 4, netSalesCents: 5996, eventId: e.id },
    { locationId: loc.id, businessDate: day("2026-12-06"), itemName: "Premix · Masala", category: "Premix", qty: 2, netSalesCents: 2998, eventId: e.id },
    { locationId: loc.id, businessDate: day("2026-12-06"), itemName: "Chai", category: "Drinks", qty: 20, netSalesCents: 12000, eventId: e.id },
  ] });
  await db.dailySales.create({ data: { locationId: loc.id, businessDate: day("2026-12-05"), netSalesCents: 36770, eventId: e.id, source: "MANUAL" } });
  const ob = await db.business.create({ data: { name: `Other ${t}`, currency: "CAD" } });
  const ol = await db.location.create({ data: { businessId: ob.id, name: "Elsewhere" } });
  await db.salesItem.create({ data: { locationId: ol.id, businessDate: day("2026-12-05"), itemName: "Premix · Masala", category: "Premix", qty: 99, netSalesCents: 1, eventId: null } });
  scope = { userId: u.id, businessId: b.id, role: "OWNER", locationId: loc.id, locationName: "Stall", availableLocations: [] };
  ids = { businessId: b.id, otherBusinessId: ob.id, eventId: e.id };
});
afterEach(async () => {
  await db.business.deleteMany({ where: { id: { in: [ids.businessId, ids.otherBusinessId] } } });
});

describe("assistant data tools", () => {
  it("reads every dataset", async () => {
    for (const k of DATASET_KEYS) {
      const out = await runTool("query_data", { dataset: k, ...(k === "event-summary" ? { event: ids.eventId } : {}) }, scope);
      expect(out.isError, `${k}: ${out.content}`).toBeFalsy();
    }
  });

  it("answers how many premix bags sold at an event", async () => {
    const out = await runTool("query_data", { dataset: "sales-items", search: "premix", event: "creatures", group_by: "item" }, scope);
    const r = JSON.parse(out.content);
    expect(r.totals).toMatchObject({ rows: 2, qty: 6, netSales: 89.94 });
  });

  it("makes a downloadable report", async () => {
    const out = await runTool("create_report", {
      title: "December premix", summary: "Masala sold 6.",
      sections: [{ heading: "By flavour", dataset: "sales-items", search: "premix", group_by: "item" }],
    }, scope);
    expect(out.isError).toBeFalsy();
    expect(out.files?.map((f) => f.mime)).toEqual(["text/html", "text/csv"]);
    expect(out.files?.[0].data).toContain("Masala sold 6.");
  });

  it("is not offered to staff", async () => {
    const out = await runTool("query_data", { dataset: "sales" }, { ...scope, role: "STAFF" });
    expect(out.isError).toBe(true);
  });
});

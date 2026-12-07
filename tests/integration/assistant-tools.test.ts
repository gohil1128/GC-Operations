import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { runTool, toolsFor } from "@/modules/assistant/tools";
import { unseal } from "@/modules/assistant/signing";
import type { Scope } from "@/lib/scope";

/*
  The assistant's tools against a real database: they only see this
  business, write tools only prepare (nothing is saved), and each role only
  gets the tools it could use on the page.
*/
const url = process.env.DATABASE_URL ?? "";
const dbName = (() => { try { return decodeURIComponent(new URL(url).pathname.slice(1)); } catch { return ""; } })();
if (!/test/i.test(dbName)) throw new Error(`Refusing to run against database "${dbName}".`);

const db = new PrismaClient();
let scope: Scope;
let ids: { businessId: string; supplierId: string; eventId: string; otherBusinessId: string; otherSupplierId: string };
const tag = () => Math.random().toString(36).slice(2, 8);

beforeAll(async () => { process.env.AUTH_SECRET = "test-secret-test-secret-test-secret"; await db.$connect(); });
beforeEach(async () => {
  const t = tag();
  const b = await db.business.create({ data: { name: `Biz ${t}`, currency: "CAD" } });
  const loc = await db.location.create({ data: { businessId: b.id, name: "Stall" } });
  const u = await db.user.create({ data: { email: `o-${t}@test.invalid`, passwordHash: "x", name: "Owner", role: "OWNER", businessId: b.id } });
  const s = await db.supplier.create({ data: { businessId: b.id, name: "Walmart" } });
  const e = await db.event.create({ data: { businessId: b.id, name: "Candy Cane Lane", startDate: new Date("2026-12-01Z"), endDate: new Date("2026-12-03Z") } });
  const ob = await db.business.create({ data: { name: `Other ${t}`, currency: "CAD" } });
  const os = await db.supplier.create({ data: { businessId: ob.id, name: "Elsewhere Foods" } });
  scope = { userId: u.id, businessId: b.id, role: "OWNER", locationId: loc.id, locationName: "Stall", availableLocations: [] };
  ids = { businessId: b.id, supplierId: s.id, eventId: e.id, otherBusinessId: ob.id, otherSupplierId: os.id };
});
afterEach(async () => {
  await db.supplier.deleteMany({ where: { businessId: { in: [ids.businessId, ids.otherBusinessId] } } });
  await db.business.deleteMany({ where: { id: { in: [ids.businessId, ids.otherBusinessId] } } });
});

describe("assistant tools", () => {
  it("only lists this business's suppliers", async () => {
    const r = await runTool("list_suppliers", {}, scope);
    expect(JSON.parse(r.content)).toEqual([{ id: ids.supplierId, name: "Walmart" }]);
  });

  it("prepares an invoice without saving it, sealed to this person", async () => {
    const r = await runTool("create_invoice", { supplier_id: ids.supplierId, invoice_date: "2026-12-02", subtotal: 200, gst: 10, pst: 0, event_id: ids.eventId }, scope);
    expect(r.isError).toBeFalsy();
    expect(r.pending?.summary).toMatch(/Walmart.*\$210\.00/);
    expect(await db.invoice.count({ where: { supplierId: ids.supplierId } })).toBe(0);
    expect(unseal(r.pending!.token, scope.userId, scope.businessId).action).toMatchObject({ kind: "create_invoice", supplierId: ids.supplierId, eventId: ids.eventId });
  });

  it("will not prepare anything against another business's records", async () => {
    const r = await runTool("create_invoice", { supplier_id: ids.otherSupplierId, invoice_date: "2026-12-02", subtotal: 5, gst: 0, pst: 0 }, scope);
    expect(r.isError).toBe(true);
    expect(r.pending).toBeUndefined();
  });

  it("rejects bad input with a message the model can act on", async () => {
    const r = await runTool("add_sales_day", { date: "Dec 2", net_sales: 100, tax: 0, tips: 0, transactions: 3 }, scope);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/YYYY-MM-DD/);
  });

  it("gives each role only its own tools, and refuses the rest", async () => {
    const staff = { ...scope, role: "STAFF" as const };
    const names = toolsFor(staff).map((t) => t.name);
    expect(names).not.toContain("invite_team_member");
    expect(names).not.toContain("delete_invoice");
    expect((await runTool("invite_team_member", { name: "X", email: "x@test.invalid", role: "STAFF" }, staff)).isError).toBe(true);
    expect(toolsFor(scope).map((t) => t.name)).toContain("invite_team_member");
  });
});

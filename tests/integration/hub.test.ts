import crypto from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "@prisma/client";
import { GET } from "@/app/api/hub/summary/route";
import { businessDayFromIso, todayIsoIn } from "@/lib/date";
import { prisma } from "@/lib/prisma";

/*
  What God's Chai Hub is told about the business, and who is told it. Refuses
  to run against a database whose name does not contain "test".
*/
const dbName = (() => { try { return decodeURIComponent(new URL(process.env.DATABASE_URL ?? "").pathname.slice(1)); } catch { return ""; } })();
if (!/test/i.test(dbName)) throw new Error(`Refusing to run against database "${dbName}". Point DATABASE_URL at one whose name contains "test".`);

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const HUB_PUBLIC_KEY = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
/** A pass as the hub signs it. Overrides make the bad ones. */
function pass(over: Record<string, unknown> = {}, key = privateKey) {
  const iat = Math.floor(Date.now() / 1000);
  const claims = { v: 1, iss: "https://hub.example.com", aud: "operations", use: "signin", email: "sam@example.com", iat, exp: iat + 60, ...over };
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return body + "." + crypto.sign(null, Buffer.from(body), key).toString("base64url");
}

const ask = async (email: string) => {
  const res = await GET(new Request("http://localhost/api/hub/summary", { headers: { authorization: `Bearer ${pass({ use: "summary", email })}` } }));
  return { status: res.status, body: await res.json() };
};
const labels = (body: { stats: { label: string }[] }) => body.stats.map((s) => s.label.replace(/,.*/, ""));
const businesses: string[] = [];
const TZ = "America/Regina";

async function business() {
  const b = await prisma.business.create({ data: { name: "Hub test", timezone: TZ, locations: { create: { name: "Cart" } } }, include: { locations: true } });
  businesses.push(b.id);
  return { id: b.id, locationId: b.locations[0].id };
}
async function user(b: { id: string; locationId: string }, role: Role, over: { approved?: boolean; mustChangePassword?: boolean; sectionPinHash?: string; lockedSections?: string[] } = {}) {
  const email = `${crypto.randomUUID()}@test.invalid`;
  await prisma.user.create({ data: { email, name: "T", role, businessId: b.id, passwordHash: "x", locations: { create: { locationId: b.locationId } }, ...over } });
  return email;
}

describe("hub summary", () => {
  let home: Awaited<ReturnType<typeof business>>;
  beforeEach(async () => {
    home = await business();
    vi.stubEnv("HUB_PUBLIC_KEY", HUB_PUBLIC_KEY);
    vi.stubEnv("GOOGLE_JOIN_BUSINESS_ID", home.id);
    const today = businessDayFromIso(todayIsoIn(TZ));
    const yesterday = new Date(today.getTime() - 86_400_000);
    const nextWeek = new Date(today.getTime() + 7 * 86_400_000);
    const supplier = await prisma.supplier.create({ data: { businessId: home.id, name: "Cups Co" } });
    await prisma.dailySales.create({ data: { locationId: home.locationId, businessDate: yesterday, netSalesCents: 54_321 } });
    const { id: createdById } = await prisma.user.findUniqueOrThrow({ where: { email: await user(home, "OWNER") } });
    const bill = { createdById, locationId: home.locationId, supplierId: supplier.id, invoiceDate: today, dateReceived: today };
    await prisma.invoice.create({ data: { ...bill, invoiceNumber: "1", totalCents: 10_000 } });
    await prisma.invoice.create({ data: { ...bill, invoiceNumber: "2", totalCents: 99_000, closedAt: new Date() } });
    await prisma.event.create({ data: { businessId: home.id, name: "Winter market", startDate: nextWeek, endDate: nextWeek } });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    // Bills hold on to their supplier, so they go first.
    await prisma.invoice.deleteMany({ where: { location: { businessId: { in: businesses } } } });
    for (const id of businesses.splice(0)) await prisma.business.delete({ where: { id } });
  });
  afterAll(() => prisma.$disconnect());

  it("gives an owner sales, open bills, the cash close and the next event", async () => {
    const { status, body } = await ask(await user(home, "OWNER"));
    expect(status).toBe(200);
    expect(labels(body)).toEqual(["Sales", "Bills to pay", "Cash to count"]);
    expect(body.stats.map((s: { value: number }) => s.value)).toEqual([54_321, 10_000, 1]);
    expect(body.attention.map((a: { title: string }) => a.title)).toEqual(["1 cash drawer not counted", "1 open bill", "Winter market"]);
  });

  it("tells staff nothing about sales or bills", async () => {
    const { body } = await ask(await user(home, "STAFF"));
    expect(labels(body)).toEqual(["Cash to count"]);
    expect(JSON.stringify(body)).not.toMatch(/54321|10000|bill|Winter/);
  });

  it("leaves out events the person has locked", async () => {
    const { body } = await ask(await user(home, "OWNER", { sectionPinHash: "x", lockedSections: ["EVENTS"] }));
    expect(JSON.stringify(body)).not.toContain("Winter market");
  });

  it("refuses other businesses, people still waiting, and strangers", async () => {
    const other = await business();
    expect((await ask(await user(other, "OWNER"))).status).toBe(403);
    expect((await ask(await user(home, "STAFF", { approved: false }))).status).toBe(403);
    expect((await ask("nobody@test.invalid")).status).toBe(403);
  });

  it("shows nothing until a handed-over password is changed", async () => {
    const { body } = await ask(await user(home, "OWNER", { mustChangePassword: true }));
    expect(body.stats).toEqual([]);
    expect(body.attention).toHaveLength(1);
  });
});

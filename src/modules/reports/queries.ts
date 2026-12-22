import { prisma } from "@/lib/prisma";
import { classifyInvoice, splitInvoiceCosts } from "./cost-classes";
import { lastNDays, dayKeyInZone, fmtBusinessDate, isoFromBusinessDay, businessDaysWindow } from "@/lib/date";
import { locationTimezone } from "@/lib/location-tz";
import { safeDivide } from "@/lib/money";
import { shareOf } from "@/lib/split";

export async function dailySummary(locationId: string, days: number) {
  const tz = await locationTimezone(locationId);
  const { from, to } = lastNDays(days, tz);
  // Shifts and stock movements are real instants: an evening shift belongs to
  // the day it was worked, not to the next one because UTC has rolled over.
  const at = businessDaysWindow(from, to, tz);
  const instants = { gte: at.start, lte: at.end };
  const [sales, shifts, closes, usage, invoices, location] = await Promise.all([
    prisma.dailySales.findMany({ where: { locationId, businessDate: { gte: from, lte: to } }, orderBy: { businessDate: "asc" } }),
    prisma.shift.findMany({ where: { locationId, start: instants }, include: { employee: true, timeEntry: true } }),
    prisma.cashClose.findMany({ where: { locationId, businessDate: { gte: from, lte: to } } }),
    prisma.inventoryMovement.findMany({
      where: { locationId, occurredAt: instants, type: "USAGE" },
      include: { ingredient: true },
    }),
    prisma.invoice.findMany({
      where: { locationId, invoiceDate: { gte: from, lte: to } },
      select: { invoiceDate: true, totalCents: true, category: true },
    }),
    prisma.location.findUnique({ where: { id: locationId }, select: { business: { select: { opexInvoiceCategories: true } } } }),
  ]);
  /*
    Food cost came only from USAGE stock movements, which nothing in the app
    records (sales are not depleted against recipes), so Food % read 0.0% for
    every real week. Without usage it now comes from the cost-of-goods
    invoices dated that day — the same figure the P&L charges.
  */
  const opexCategories = location?.business.opexInvoiceCategories ?? [];
  const foodFromInvoices = usage.length === 0;

  return Array.from({ length: days }, (_, i) => new Date(from.getTime() + i * 86_400_000)).map((d) => {
    const key = isoFromBusinessDay(d);
    const sale = sales.find((s) => isoFromBusinessDay(s.businessDate) === key);
    const close = closes.find((c) => isoFromBusinessDay(c.businessDate) === key);
    const dayShifts = shifts.filter((s) => dayKeyInZone(s.start, tz) === key);
    const dayUsage = usage.filter((m) => dayKeyInZone(m.occurredAt, tz) === key);
    const laborCents = dayShifts.reduce((a, s) => a + Math.round(((s.timeEntry?.actualMinutes ?? s.scheduledMinutes) / 60) * (s.hourlyRateCents ?? s.employee.hourlyRateCents)), 0);
    const foodCents = foodFromInvoices
      ? invoices
          .filter((i) => isoFromBusinessDay(i.invoiceDate) === key && classifyInvoice(i.category, opexCategories) === "cogs")
          .reduce((a, i) => a + i.totalCents, 0)
      : dayUsage.reduce((a, m) => a + Math.round(Math.abs(m.qty) * m.ingredient.avgCostCents), 0);
    const net = sale?.netSalesCents ?? 0;
    return {
      date: fmtBusinessDate(d),
      iso: key,
      hasSales: !!sale,
      netSalesCents: net,
      tipsCents: sale?.tipsCents ?? 0,
      guests: sale?.guestCount ?? 0,
      foodCostCents: foodCents,
      laborCostCents: laborCents,
      foodPct: safeDivide(foodCents, net) * 100,
      laborPct: safeDivide(laborCents, net) * 100,
      cashOverShortCents: close?.overShortCents ?? 0,
    };
  });
}

export async function weeklyTrend(locationId: string, weeks: number) {
  const days = weeks * 7;
  const summary = await dailySummary(locationId, days);
  // bucket by week index from end
  const buckets: Record<number, typeof summary> = {};
  for (let i = 0; i < summary.length; i++) {
    const idx = Math.floor(i / 7);
    buckets[idx] = buckets[idx] ?? [];
    buckets[idx].push(summary[i]);
  }
  return Object.entries(buckets).map(([k, rows]) => {
    const sales = rows.reduce((a, r) => a + r.netSalesCents, 0);
    const food = rows.reduce((a, r) => a + r.foodCostCents, 0);
    const labor = rows.reduce((a, r) => a + r.laborCostCents, 0);
    return {
      label: `Week ${Number(k) + 1}`,
      from: rows[0].date,
      to: rows[rows.length - 1].date,
      netSalesCents: sales,
      foodCostCents: food,
      laborCostCents: labor,
      // No sales, no percentage: 0.0% would be the best result there is, for a
      // week that only spent money.
      foodPct: sales > 0 ? (food / sales) * 100 : null,
      laborPct: sales > 0 ? (labor / sales) * 100 : null,
    };
  });
}

export async function purchaseSpendByPeriod(locationId: string, days: number) {
  const tz = await locationTimezone(locationId);
  const { from, to } = lastNDays(days, tz);
  const at = businessDaysWindow(from, to, tz);
  // Invoices are the operator's actual bills; POs cover anything ordered but
  // not yet invoiced. Both count toward supplier spend.
  const [pos, invoices] = await Promise.all([
    // A PO counts only while it is a real order not yet billed: drafts and
    // cancelled orders are not spend, and an invoiced PO is already counted
    // through its invoice (it was counted twice).
    prisma.purchaseOrder.findMany({
      where: { locationId, orderedAt: { gte: at.start, lte: at.end }, status: { in: ["SENT", "RECEIVED"] }, invoices: { none: {} } },
      include: { supplier: { select: { name: true } } },
    }),
    prisma.invoice.findMany({
      where: { locationId, invoiceDate: { gte: from, lte: to } },
      select: { supplierId: true, totalCents: true, supplier: { select: { name: true } } },
    }),
  ]);
  const bySupplier = new Map<string, { name: string; orderCount: number; spendCents: number }>();
  const bump = (supplierId: string, name: string, cents: number) => {
    if (!bySupplier.has(supplierId)) bySupplier.set(supplierId, { name, orderCount: 0, spendCents: 0 });
    const e = bySupplier.get(supplierId)!;
    e.orderCount += 1;
    e.spendCents += cents;
  };
  for (const i of invoices) bump(i.supplierId, i.supplier.name, i.totalCents);
  for (const p of pos) bump(p.supplierId, p.supplier.name, p.totalCents);
  return Array.from(bySupplier.values()).sort((a, b) => b.spendCents - a.spendCents);
}

// Supplier spend matrix: how much has gone to each supplier, split by event
// tag and overall (all-time, invoice-based). Rows = suppliers, columns = the
// events that actually carry spend + an "untagged" bucket + a total.
export async function supplierSpendByEvent(locationId: string) {
  const invoices = await prisma.invoice.findMany({
    where: { locationId },
    select: {
      supplierId: true,
      totalCents: true,
      appliesToAllEvents: true,
      supplier: { select: { name: true } },
      event: { select: { id: true, name: true, color: true, startDate: true } },
    },
  });

  // Events that appear on at least one invoice, oldest first
  const eventMap = new Map<string, { id: string; name: string; color: string | null; startDate: Date }>();
  for (const inv of invoices) {
    if (inv.event && !eventMap.has(inv.event.id)) eventMap.set(inv.event.id, inv.event);
  }
  const events = [...eventMap.values()].sort((a, b) => a.startDate.getTime() - b.startDate.getTime());

  type Row = { supplierId: string; name: string; byEvent: Record<string, number>; sharedCents: number; untaggedCents: number; totalCents: number };
  const rows = new Map<string, Row>();
  let grandTotal = 0;
  let grandUntagged = 0;
  let grandShared = 0;
  const eventTotals: Record<string, number> = {};

  for (const inv of invoices) {
    let row = rows.get(inv.supplierId);
    if (!row) {
      row = { supplierId: inv.supplierId, name: inv.supplier.name, byEvent: {}, sharedCents: 0, untaggedCents: 0, totalCents: 0 };
      rows.set(inv.supplierId, row);
    }
    row.totalCents += inv.totalCents;
    grandTotal += inv.totalCents;
    if (inv.appliesToAllEvents) {
      row.sharedCents += inv.totalCents;
      grandShared += inv.totalCents;
    } else if (inv.event) {
      row.byEvent[inv.event.id] = (row.byEvent[inv.event.id] ?? 0) + inv.totalCents;
      eventTotals[inv.event.id] = (eventTotals[inv.event.id] ?? 0) + inv.totalCents;
    } else {
      row.untaggedCents += inv.totalCents;
      grandUntagged += inv.totalCents;
    }
  }

  return {
    events: events.map((e) => ({ id: e.id, name: e.name, color: e.color })),
    suppliers: [...rows.values()].sort((a, b) => b.totalCents - a.totalCents),
    eventTotals,
    grandShared,
    grandUntagged,
    grandTotal,
    hasShared: grandShared > 0,
    hasUntagged: grandUntagged > 0,
  };
}

// Invoice spend by CATEGORY × event — mirrors supplierSpendByEvent but grouped
// by what the bill was for (Ingredients & Supplies, Packaging, etc.) instead
// of who it was billed by. Shared "all events" invoices get their own column,
// same as the supplier matrix; uncategorized invoices get an "Uncategorized"
// bucket instead of being dropped.
export async function categorySpendByEvent(locationId: string) {
  const invoices = await prisma.invoice.findMany({
    where: { locationId },
    select: {
      category: true,
      totalCents: true,
      appliesToAllEvents: true,
      event: { select: { id: true, name: true, color: true, startDate: true } },
    },
  });

  const eventMap = new Map<string, { id: string; name: string; color: string | null; startDate: Date }>();
  for (const inv of invoices) {
    if (inv.event && !eventMap.has(inv.event.id)) eventMap.set(inv.event.id, inv.event);
  }
  const events = [...eventMap.values()].sort((a, b) => a.startDate.getTime() - b.startDate.getTime());

  type Row = { category: string; byEvent: Record<string, number>; sharedCents: number; untaggedCents: number; totalCents: number };
  const rows = new Map<string, Row>();
  let grandTotal = 0;
  let grandUntagged = 0;
  let grandShared = 0;
  const eventTotals: Record<string, number> = {};

  for (const inv of invoices) {
    const key = inv.category?.trim() || "Uncategorized";
    let row = rows.get(key);
    if (!row) {
      row = { category: key, byEvent: {}, sharedCents: 0, untaggedCents: 0, totalCents: 0 };
      rows.set(key, row);
    }
    row.totalCents += inv.totalCents;
    grandTotal += inv.totalCents;
    if (inv.appliesToAllEvents) {
      row.sharedCents += inv.totalCents;
      grandShared += inv.totalCents;
    } else if (inv.event) {
      row.byEvent[inv.event.id] = (row.byEvent[inv.event.id] ?? 0) + inv.totalCents;
      eventTotals[inv.event.id] = (eventTotals[inv.event.id] ?? 0) + inv.totalCents;
    } else {
      row.untaggedCents += inv.totalCents;
      grandUntagged += inv.totalCents;
    }
  }

  return {
    events: events.map((e) => ({ id: e.id, name: e.name, color: e.color })),
    categories: [...rows.values()].sort((a, b) => b.totalCents - a.totalCents),
    eventTotals,
    grandShared,
    grandUntagged,
    grandTotal,
    hasShared: grandShared > 0,
    hasUntagged: grandUntagged > 0,
  };
}

// P&L per event + overall. Event columns use the event tag for sales,
// invoices (COGS) and expenses, the event's own fee, and its date window for
// labor (shifts carry no tag). Overall covers everything in scope, including
// untagged rows, so it's the true business-wide picture.
export type PnlColumn = {
  key: string; // event id or "overall"
  name: string;
  color: string | null;
  txns: number;
  /** Net sales on days whose transactions were counted: what an average ticket divides. */
  countedSalesCents: number;
  netSalesCents: number;
  tipsCents: number;
  // Supplier invoices for goods — what was consumed making what was sold.
  cogsCents: number;
  laborCents: number;
  // Recorded expenses, plus the supplier invoices this business books below
  // the gross-profit line: rent, marketing, equipment and the like.
  opexCents: number;
  feeCents: number; // event fees
  // Net sales less cost of goods — what the recipe itself earns, before any
  // cost of being open. The figure that says whether the menu works.
  grossProfitCents: number;
  grossMarginPct: number;
  profitCents: number;
  marginPct: number;
};

/**
 * P&L per event plus an overall column.
 *
 * `range` narrows every input to a date window and drops event columns that
 * don't overlap it, so the Overview's period control changes the statement
 * rather than just its heading. Omitted, the statement is all-time — which is
 * what the reports page and the CSV export want.
 */
export async function pnlByEvent(
  businessId: string,
  locationId: string,
  range?: { start: Date; end: Date } | null,
): Promise<PnlColumn[]> {
  const within = range ? { gte: range.start, lte: range.end } : undefined;
  const [business, allEvents, sales, invoices, expenses, shifts] = await Promise.all([
    prisma.business.findUnique({
      where: { id: businessId },
      select: { opexInvoiceCategories: true, timezone: true },
    }),
    prisma.event.findMany({
      where: { businessId },
      select: { id: true, name: true, color: true, startDate: true, endDate: true, feeCents: true },
      // id breaks ties so every page agrees on which event gets a leftover cent.
      orderBy: [{ startDate: "asc" }, { id: "asc" }],
    }),
    prisma.dailySales.findMany({
      where: { locationId, ...(within ? { businessDate: within } : {}) },
      select: { eventId: true, netSalesCents: true, tipsCents: true, guestCount: true },
    }),
    prisma.invoice.findMany({
      where: { locationId, ...(within ? { invoiceDate: within } : {}) },
      select: { eventId: true, totalCents: true, appliesToAllEvents: true, category: true },
    }),
    prisma.expense.findMany({
      where: { locationId, ...(within ? { businessDate: within } : {}) },
      select: { eventId: true, amountCents: true },
    }),
    prisma.shift.findMany({
      where: { locationId, ...(within ? { start: within } : {}) },
      select: {
        start: true,
        scheduledMinutes: true,
        hourlyRateCents: true,
        timeEntry: { select: { actualMinutes: true } },
        employee: { select: { hourlyRateCents: true } },
      },
    }),
  ]);

  // An event belongs in the statement when its dates overlap the window at
  // all — a two-week festival still counts when you're looking at one of its
  // weeks. Its fee, though, is a one-off, so it is only charged when the
  // event actually starts inside the window; otherwise a month-by-month read
  // would bill the same booth fee twice.
  const events = range
    ? allEvents.filter((e) => e.startDate <= range.end && e.endDate >= range.start)
    : allEvents;
  const feeFor = (e: (typeof allEvents)[number]) =>
    !range || (e.startDate >= range.start && e.startDate <= range.end) ? e.feeCents : 0;

  const shiftCost = (s: (typeof shifts)[number]) =>
    Math.round(((s.timeEntry?.actualMinutes ?? s.scheduledMinutes) / 60) * (s.hourlyRateCents ?? s.employee.hourlyRateCents));

  const windows = events.map((e) => ({ id: e.id, ...businessDaysWindow(e.startDate, e.endDate, business?.timezone ?? "UTC") }));
  const eventsOn = (at: Date) => windows.filter((w) => at >= w.start && at <= w.end).map((w) => w.id);
  const opexCategories = business?.opexInvoiceCategories ?? [];
  const shareDiv = Math.max(1, events.length);
  const build = (key: string, name: string, color: string | null, filter: {
    eventId?: string;
    feeCents: number;
  }): PnlColumn => {
    const matchTag = <T extends { eventId: string | null }>(rows: T[]) =>
      filter.eventId ? rows.filter((r) => r.eventId === filter.eventId) : rows;
    const s = matchTag(sales);
    // Shared "all events" invoices join every event column at 1/N; the
    // overall column includes them once at full value.
    // Each event's share of a shared invoice, split so the shares add back up
    // to the invoice exactly (see lib/split.ts).
    const shareIndex = filter.eventId ? events.findIndex((e) => e.id === filter.eventId) : -1;
    const inv = filter.eventId
      ? invoices
          .filter((r) => r.eventId === filter.eventId || r.appliesToAllEvents)
          .map((r) => (r.appliesToAllEvents ? { ...r, totalCents: shareOf(r.totalCents, shareDiv, shareIndex) } : r))
      : invoices;
    const exp = matchTag(expenses);

    const netSalesCents = s.reduce((a, r) => a + r.netSalesCents, 0);
    const tipsCents = s.reduce((a, r) => a + r.tipsCents, 0);
    const txns = s.reduce((a, r) => a + r.guestCount, 0);
    const countedSalesCents = s.reduce((a, r) => a + (r.guestCount > 0 ? r.netSalesCents : 0), 0);
    // Rent, marketing and a new urn are costs of being open, not costs of the
    // chai. Charging them against gross margin made the recipe look worse than
    // it is — see cost-classes.ts.
    const split = splitInvoiceCosts(inv, opexCategories);
    const cogsCents = split.cogsCents;
    const opexCents = exp.reduce((a, r) => a + r.amountCents, 0) + split.opexCents;
    /*
      Shifts carry no event, so a shift belongs to the event whose days it was
      worked on. When two events ran that day it is split between them, like a
      shared invoice: charged whole to both, the columns added up to more
      labour than was ever paid.
    */
    const laborCents = shifts.reduce((a, sh) => {
      if (!filter.eventId) return a + shiftCost(sh);
      const on = eventsOn(sh.start);
      const at = on.indexOf(filter.eventId);
      return at < 0 ? a : a + shareOf(shiftCost(sh), on.length, at);
    }, 0);
    const grossProfitCents = netSalesCents - cogsCents;
    const grossMarginPct = netSalesCents > 0 ? (grossProfitCents / netSalesCents) * 100 : 0;
    const profitCents = netSalesCents - cogsCents - laborCents - opexCents - filter.feeCents;
    const marginPct = netSalesCents > 0 ? (profitCents / netSalesCents) * 100 : 0;

    return {
      key, name, color, txns, countedSalesCents, netSalesCents, tipsCents,
      cogsCents, laborCents, opexCents, feeCents: filter.feeCents,
      grossProfitCents, grossMarginPct,
      profitCents, marginPct,
    };
  };

  const columns = events.map((e) =>
    build(e.id, e.name, e.color, {
      eventId: e.id,
      feeCents: feeFor(e),
    }),
  );
  const totalFees = events.reduce((a, e) => a + feeFor(e), 0);
  columns.push(build("overall", "Overall", null, { feeCents: totalFees }));
  return columns;
}

import { prisma } from "@/lib/prisma";
import { isoFromBusinessDay, stampInZone } from "@/lib/date";
import { PREMIX_CATEGORY } from "@/modules/square/premix";
import { itemCategories } from "@/modules/items/item-category";
import { normalizeCategory } from "@/modules/items/categories";

/*
  The sales log: what sold, line by line, with the moment Square recorded it
  and the moment it was first recorded here. Filled by the Square sync
  (src/modules/square/sync.ts); the totals elsewhere never read from it.

  An event and a category are looked up when read rather than stored, because
  both are changed after the fact and the log has to agree with the rest.
*/

export type LoggedSale = {
  orderId: string;
  soldAt: Date;
  recordedAt: Date;
  netSalesCents: number;
  /** Nothing sold on this order: money going back for an earlier one. */
  isRefund: boolean;
  lines: { key: string; itemName: string; qty: number; netSalesCents: number }[];
};

/** One day of the log, newest sale first, with the days either side that have one. */
export async function getSaleLogDay(p: { locationId: string; eventId: string | null; day: Date | null }) {
  const tagged = p.eventId
    ? (await prisma.dailySales.findMany({ where: { locationId: p.locationId, eventId: p.eventId }, select: { businessDate: true } })).map((d) => d.businessDate)
    : null;
  const days = (await prisma.saleLine.groupBy({
    by: ["businessDate"],
    where: { locationId: p.locationId, ...(tagged ? { businessDate: { in: tagged } } : {}) },
    orderBy: { businessDate: "desc" },
  })).map((d) => d.businessDate);

  const asked = p.day ? days.findIndex((d) => d.getTime() === p.day!.getTime()) : 0;
  const at = asked < 0 ? 0 : asked;
  const day = days[at] ?? null;
  if (!day) return { day: null, older: null, newer: null, sales: [] as LoggedSale[], saleCount: 0, itemCount: 0, netSalesCents: 0 };

  const lines = await prisma.saleLine.findMany({
    where: { locationId: p.locationId, businessDate: day },
    orderBy: [{ soldAt: "desc" }, { orderId: "asc" }, { lineKey: "asc" }],
  });
  const byOrder = new Map<string, LoggedSale>();
  for (const l of lines) {
    const s = byOrder.get(l.orderId) ?? { orderId: l.orderId, soldAt: l.soldAt, recordedAt: l.recordedAt, netSalesCents: 0, isRefund: true, lines: [] };
    if (!l.lineKey.startsWith("r")) s.isRefund = false;
    s.netSalesCents += l.netSalesCents;
    s.lines.push({ key: l.lineKey, itemName: l.itemName, qty: l.qty, netSalesCents: l.netSalesCents });
    byOrder.set(l.orderId, s);
  }
  return {
    day,
    older: days[at + 1] ?? null,
    newer: at > 0 ? days[at - 1] : null,
    sales: [...byOrder.values()],
    saleCount: [...byOrder.values()].filter((s) => !s.isRefund).length,
    itemCount: lines.reduce((a, l) => a + l.qty, 0),
    netSalesCents: lines.reduce((a, l) => a + l.netSalesCents, 0),
  };
}

/** Whether some sales days in the app are still waiting for their times. */
export async function saleLogPending(businessId: string, locationId: string): Promise<boolean> {
  const [conn, oldest] = await Promise.all([
    prisma.squareConnection.findUnique({ where: { businessId }, select: { saleLogFromDay: true, locationId: true } }),
    prisma.dailySales.findFirst({ where: { locationId }, orderBy: { businessDate: "asc" }, select: { businessDate: true } }),
  ]);
  if (!conn || conn.locationId !== locationId || !oldest) return false;
  return !conn.saleLogFromDay || conn.saleLogFromDay > isoFromBusinessDay(oldest.businessDate);
}

/** The whole log as flat rows, for the download and the assistant. */
export async function saleLogRows(locationId: string, timeZone: string) {
  const [lines, category, days] = await Promise.all([
    prisma.saleLine.findMany({ where: { locationId }, orderBy: [{ soldAt: "desc" }, { orderId: "asc" }, { lineKey: "asc" }] }),
    itemCategories(locationId),
    prisma.dailySales.findMany({ where: { locationId }, select: { businessDate: true, event: { select: { name: true } } } }),
  ]);
  const event = new Map(days.map((d) => [d.businessDate.getTime(), d.event?.name ?? ""]));
  return lines.map((l) => {
    const time = stampInZone(l.soldAt, timeZone).slice(11);
    return {
      day: isoFromBusinessDay(l.businessDate),
      time,
      hour: `${time.slice(0, 2)}:00`,
      itemName: l.itemName,
      category: normalizeCategory(category.get(l.itemName) ?? (l.itemName.startsWith("Premix · ") ? PREMIX_CATEGORY : null), l.itemName),
      qty: l.qty,
      netSalesCents: l.netSalesCents,
      taxCents: l.taxCents,
      event: event.get(l.businessDate.getTime()) ?? "",
      recordedAt: stampInZone(l.recordedAt, timeZone),
      orderId: l.orderId,
    };
  });
}

import { prisma } from "@/lib/prisma";

/**
 * Net sales for the window of equal length immediately before `range`.
 *
 * The Overview's headline shows a change figure. "vs last season" isn't
 * derivable — the app has no season concept — so the comparison is against the
 * preceding stretch of the same length, and the label says exactly that.
 * Returns null when that earlier window has no sales at all, since a change
 * from zero is a meaningless percentage.
 */
export async function getPriorNetSales(
  businessId: string,
  locationId: string,
  eventId: string | null,
): Promise<{ cents: number; label: string } | null> {
  /*
    The Overview is scoped by event, and its range is all-time, so "the
    preceding window of the same length" was 1900–1999: always empty, so the
    comparison never showed. For one event the meaningful comparison is the
    event before it; for all events there is no earlier period, and the
    Overview says so.
  */
  if (!eventId) return null;
  const event = await prisma.event.findFirst({ where: { id: eventId, businessId }, select: { startDate: true } });
  if (!event) return null;
  const prev = await prisma.event.findFirst({
    where: { businessId, id: { not: eventId }, startDate: { lt: event.startDate }, dailySales: { some: { locationId } } },
    orderBy: [{ startDate: "desc" }, { id: "desc" }],
    select: { id: true, name: true },
  });
  if (!prev) return null;
  const agg = await prisma.dailySales.aggregate({ where: { locationId, eventId: prev.id }, _sum: { netSalesCents: true } });
  const cents = agg._sum.netSalesCents ?? 0;
  return cents > 0 ? { cents, label: prev.name } : null;
}

/*
  The last N days that actually took money, oldest first, for the Overview's
  hero chart.

  Trading days, not calendar days. The reference this design follows draws the
  last seven calendar days, which suits a business that opens every day; this
  one trades at events with weeks of nothing between them, so a calendar week
  would usually be seven empty bars. The last seven nights it was open is the
  same question asked of the business that actually exists.

  Scoped to the event when one is selected, so the chart moves with the rest
  of the page. One read on the (locationId, businessDate) index, capped at N.
*/
export async function recentTradingDays(locationId: string, eventId?: string | null, n = 7) {
  const rows = await prisma.dailySales.findMany({
    where: { locationId, netSalesCents: { gt: 0 }, ...(eventId ? { eventId } : {}) },
    orderBy: { businessDate: "desc" },
    take: n,
    select: { businessDate: true, netSalesCents: true },
  });
  return rows.reverse();
}

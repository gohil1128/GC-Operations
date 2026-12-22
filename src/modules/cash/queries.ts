import { prisma } from "@/lib/prisma";
import { lastNDays, businessDayFromIso } from "@/lib/date";
import { locationTimezone } from "@/lib/location-tz";

/** `days` null reads every close there is, for exports: a total must not quietly stop a year back. */
export async function listCashCloses(locationId: string, days: number | null = 30, eventId?: string | null) {
  const window = days === null ? null : lastNDays(days, await locationTimezone(locationId));
  return prisma.cashClose.findMany({
    where: {
      locationId,
      ...(window ? { businessDate: { gte: window.from, lte: window.to } } : {}),
      ...(eventId ? { eventId } : {}),
    },
    include: {
      closedBy: { select: { name: true } },
      verifiedBy: { select: { name: true } },
      event: { select: { id: true, name: true, color: true } },
    },
    orderBy: { businessDate: "desc" },
  });
}

export async function getCashCloseByDate(locationId: string, isoDate: string) {
  return prisma.cashClose.findFirst({
    where: { locationId, businessDate: businessDayFromIso(isoDate) },
    include: {
      closedBy: { select: { name: true } },
      verifiedBy: { select: { name: true } },
    },
  });
}

export async function getSalesForDate(locationId: string, isoDate: string) {
  return prisma.dailySales.findFirst({
    where: { locationId, businessDate: businessDayFromIso(isoDate) },
  });
}

export async function listDepositsForDate(locationId: string, isoDate: string) {
  return prisma.deposit.findMany({
    where: { locationId, businessDate: businessDayFromIso(isoDate) },
    orderBy: { sequence: "asc" },
  });
}

/**
 * The most recent payouts, newest first.
 *
 * Bounded. /cash asked for a ten-year window, which is every payout a business
 * has ever recorded, and then rendered the whole array TWICE — once for the
 * desktop table and once for the mobile list. A daily trader passes a thousand
 * rows inside three years, none of which anyone scrolls to.
 *
 * The total beside the list does NOT come from here: getCashPosition sums it in
 * the database, so capping the list cannot make the figure wrong.
 */
export async function listPayouts(locationId: string, limit: number | null = 50) {
  return prisma.cashPayout.findMany({
    where: { locationId },
    orderBy: [{ businessDate: "desc" }, { createdAt: "asc" }],
    ...(limit === null ? {} : { take: limit }),
  });
}

export async function listPayoutsForDate(locationId: string, isoDate: string) {
  return prisma.cashPayout.findMany({
    where: { locationId, businessDate: businessDayFromIso(isoDate) },
    orderBy: { createdAt: "asc" },
  });
}

/*
  The cash position: how much cash the business is actually holding, across
  every event it has ever traded.

  Not the latest drawer count, which is what this used to be. This business
  trades at events with weeks of nothing between them, so "the most recent
  close" answered a question about one market day rather than about the cash
  box — and a thirty-day window could easily contain no trading at all.

  Per close the arithmetic is unchanged, and is the same one the tile has
  always claimed: the till as counted, less the float that was put in to make
  change. Banked cash and payouts are NOT taken off again — both left the
  drawer before it was counted, so they are already missing from the count.
  Subtracting them here would deduct the same money twice.

  A close with a zero count is left out rather than counted as minus the
  float. A till that was counted always has at least the float in it, so zero
  means nobody counted it — usually an entry saved with the amount left at its
  default. Counting those would quietly drag the total down by the float for
  every one of them. They are returned as `uncounted` so the page can say how
  many were skipped instead of hiding the gap.
*/
export async function getCashPosition(locationId: string) {
  /*
    Aggregated in the database, not in Node.

    This used to `findMany` every CashClose a location had ever recorded — all
    six columns of each — and then reduce the lot down to five scalars. The rows
    were never shown; they were summed and thrown away. A customer three years
    in was reading their entire history on every visit to /cash, and the page
    got measurably slower every season they stayed.

    SUM(cash) - SUM(opening) over the counted rows is the same number as
    SUM(cash - opening), which is what lets this be an aggregate at all.

    Five queries, all covered by the (locationId, businessDate) index, and the
    cost no longer grows with tenure.
  */
  const countedWhere = { locationId, cashCents: { gt: 0 } };

  const [counted, everything, banked, paidOut, byKind, newest, oldest] = await Promise.all([
    prisma.cashClose.aggregate({
      where: countedWhere,
      _sum: { cashCents: true, openingCents: true },
      _count: true,
    }),
    prisma.cashClose.aggregate({
      where: { locationId },
      _sum: { overShortCents: true },
      _count: true,
    }),
    // From the deposits themselves, like the payouts: money banked on a day
    // nobody closed is still banked.
    prisma.deposit.aggregate({ where: { locationId }, _sum: { amountCents: true } }),
    prisma.cashPayout.aggregate({
      where: { locationId },
      _sum: { amountCents: true },
      _count: true,
    }),
    /*
      The same total, split by what the money was for.

      Every payout already records its kind, and nothing ever added them up —
      so reimbursing somebody who bought cups on their own card sat in one
      undifferentiated "Paid out" figure next to cash handed straight to a
      supplier. They leave the till the same way and belong in the same
      reconciliation, but they are not the same thing to look at: one is money
      owed to a person and settled, the other is a purchase.

      Grouped rather than three aggregates, so a kind added later needs no
      query.
    */
    prisma.cashPayout.groupBy({
      by: ["kind"],
      where: { locationId },
      _sum: { amountCents: true },
      _count: true,
    }),
    // The float and safe count belong to the most recent counted till, not to
    // the most recent close — an uncounted entry has neither.
    prisma.cashClose.findFirst({
      where: countedWhere,
      orderBy: { businessDate: "desc" },
      select: { businessDate: true, openingCents: true, safeCountCents: true },
    }),
    prisma.cashClose.findFirst({
      where: countedWhere,
      orderBy: { businessDate: "asc" },
      select: { businessDate: true },
    }),
  ]);

  return {
    inHandCents: (counted._sum.cashCents ?? 0) - (counted._sum.openingCents ?? 0),
    countedTills: counted._count,
    uncounted: everything._count - counted._count,
    closes: everything._count,
    // The float is working change rather than takings, so it is netted out of
    // the figure above — but it is real cash in the box, so it is named.
    floatCents: newest?.openingCents ?? 0,
    safeCents: newest?.safeCountCents ?? 0,
    bankedCents: banked._sum.amountCents ?? 0,
    paidOutCents: paidOut._sum.amountCents ?? 0,
    payoutCount: paidOut._count,
    paidOutByKind: byKind
      .map((k) => ({
        kind: k.kind,
        amountCents: k._sum.amountCents ?? 0,
        count: k._count,
      }))
      .sort((a, b) => b.amountCents - a.amountCents),
    overShortCents: everything._sum.overShortCents ?? 0,
    // The earliest till that was actually counted, not the earliest close —
    // the figure covers the counted ones, so that is the date it runs from.
    firstCountedDate: oldest?.businessDate ?? null,
    lastCountedDate: newest?.businessDate ?? null,
  };
}

/*
  Did a day take money and never get counted?

  This feeds two things the v3 design adds: the rust dot on the sidebar's Cash
  item and the banner across the top of the Overview. Both run on every page
  load, so this has to be cheap.

  It is two indexed range reads over the same (locationId, businessDate) index
  and a set difference in Node, rather than a LEFT JOIN ... IS NULL. The window
  is bounded at 30 days because the question is "is there a drawer still owed",
  not "has every drawer in history been counted" — a close from last season
  that was never counted is not something anybody is going to act on tonight,
  and leaving the window open would make this grow with tenure.

  Only days that actually took money count. A day with no sales has no drawer
  to count, and flagging it would put a permanent dot on the nav of any
  business that does not trade every day — which is this one.
*/
export async function findUncountedDrawers(locationId: string, days = 30) {
  const { from, to } = lastNDays(days, await locationTimezone(locationId));
  const range = { gte: from, lte: to };

  const [sold, closed] = await Promise.all([
    prisma.dailySales.findMany({
      where: { locationId, businessDate: range, netSalesCents: { gt: 0 } },
      select: { businessDate: true },
      orderBy: { businessDate: "desc" },
    }),
    prisma.cashClose.findMany({
      where: { locationId, businessDate: range },
      select: { businessDate: true },
    }),
  ]);

  const counted = new Set(closed.map((c) => c.businessDate.toISOString()));
  const missing = sold.filter((d) => !counted.has(d.businessDate.toISOString()));
  // Newest first, so the banner can name the most recent one.
  return { count: missing.length, latest: missing[0]?.businessDate ?? null };
}

/*
  When sales last arrived from the POS, for the sidebar's Connected section.
  null means they never have — which is a real state here, since a business can
  key its sales in by hand and never connect Square at all.
*/
export async function lastPosImportAt(locationId: string) {
  const row = await prisma.dailySales.findFirst({
    where: { locationId, source: "POS" },
    orderBy: { updatedAt: "desc" },
    select: { updatedAt: true },
  });
  return row?.updatedAt ?? null;
}

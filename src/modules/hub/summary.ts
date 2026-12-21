import { fmtBusinessDate, businessDayFromIso, todayIsoIn } from "@/lib/date";
import { can } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { findUncountedDrawers } from "@/modules/cash/queries";
import { recentTradingDays } from "@/modules/dashboard/queries";
import { listUpcomingEvents } from "@/modules/events/queries";
import type { HubAccount } from "@/modules/hub/account";

type Stat = { label: string; value: number; format?: "money"; currency?: string; path: string };
type Attention = { title: string; detail?: string; urgent?: boolean; path: string };

/*
  What the hub's home screen shows this person. Every figure sits behind the
  same capability as the page it comes from, so a staff member gets the cash
  close and nothing about sales or bills.
*/
export async function hubSummary(user: HubAccount): Promise<{ stats: Stat[]; attention: Attention[] }> {
  // Nothing here opens until they pick their own password, so nothing is shown either.
  if (user.mustChangePassword) {
    return { stats: [], attention: [{ title: "Choose your own password to start using Operations", path: "/" }] };
  }

  const [membership, business] = await Promise.all([
    // The location the app itself opens on when none has been picked (see getScope).
    prisma.userLocation.findFirst({ where: { userId: user.id }, orderBy: { location: { name: "asc" } }, select: { locationId: true } }),
    prisma.business.findUniqueOrThrow({ where: { id: user.businessId }, select: { timezone: true, currency: true } }),
  ]);
  if (!membership) return { stats: [], attention: [] };
  const { locationId } = membership;
  const { currency } = business;
  const today = businessDayFromIso(todayIsoIn(business.timezone));
  const eventsLocked = Boolean(user.sectionPinHash) && user.lockedSections.includes("EVENTS");

  const [days, bills, drawers, events] = await Promise.all([
    can(user.role, "overview") ? recentTradingDays(locationId, null, 1) : [],
    can(user.role, "purchasing")
      ? prisma.invoice.aggregate({ where: { locationId, closedAt: null }, _count: true, _sum: { totalCents: true } })
      : null,
    can(user.role, "cash") ? findUncountedDrawers(locationId) : null,
    can(user.role, "events") && !eventsLocked ? listUpcomingEvents(user.businessId, today, 1) : [],
  ]);

  const stats: Stat[] = [];
  const attention: Attention[] = [];
  const lastDay = days.at(-1);
  if (lastDay) {
    stats.push({ label: `Sales, ${fmtBusinessDate(lastDay.businessDate, "MMM d")}`, value: lastDay.netSalesCents, format: "money", currency, path: "/sales" });
  }
  if (bills) {
    stats.push({ label: "Bills to pay", value: bills._sum.totalCents ?? 0, format: "money", currency, path: "/purchasing/invoices" });
    if (bills._count) attention.push({ title: `${bills._count} open ${bills._count === 1 ? "bill" : "bills"}`, path: "/purchasing/invoices" });
  }
  if (drawers) {
    stats.push({ label: "Cash to count", value: drawers.count, path: "/cash" });
    if (drawers.count && drawers.latest) {
      attention.unshift({
        title: `${drawers.count} cash ${drawers.count === 1 ? "drawer" : "drawers"} not counted`,
        detail: `Latest: ${fmtBusinessDate(drawers.latest, "MMM d")}`,
        urgent: drawers.latest < today, // today is still being sold
        path: "/cash",
      });
    }
  }
  const next = events[0];
  if (next) {
    const started = next.startDate.getTime() <= today.getTime();
    attention.push({ title: next.name, detail: started ? "On now" : `Starts ${fmtBusinessDate(next.startDate, "EEE, MMM d")}`, path: `/events/${next.id}` });
  }
  return { stats, attention };
}

import { prisma } from "@/lib/prisma";
import { lastNDays, businessDaysWindow, businessDayFromIso } from "@/lib/date";
import { locationTimezone } from "@/lib/location-tz";

export async function listEmployees(businessId: string) {
  return prisma.employee.findMany({ where: { businessId }, orderBy: { name: "asc" } });
}

export async function listShifts(locationId: string, from: Date, to: Date) {
  return prisma.shift.findMany({
    where: { locationId, start: { gte: from, lte: to } },
    include: { employee: true, timeEntry: true },
    orderBy: { start: "asc" },
  });
}

export async function getLaborReport(locationId: string, days: number) {
  const tz = await locationTimezone(locationId);
  const { from, to } = lastNDays(days, tz);
  const at = businessDaysWindow(from, to, tz);
  const [shifts, sales] = await Promise.all([
    prisma.shift.findMany({
      where: { locationId, start: { gte: at.start, lte: at.end } },
      include: { employee: true, timeEntry: true },
    }),
    prisma.dailySales.findMany({ where: { locationId, businessDate: { gte: from, lte: to } } }),
  ]);
  const netSalesCents = sales.reduce((a, s) => a + s.netSalesCents, 0);

  /*
    actualMin and trackedMin only count shifts that have a time entry: a shift
    nobody clocked is not "0 hours worked", it is unrecorded. Variance compares
    clocked hours with the schedule for those same shifts. Cost is priced the
    way the P&L prices a shift — actual minutes when recorded (even 0), else the
    schedule — so this page and the statement agree.
  */
  const byEmployee = new Map<string, { name: string; position: string; rate: number; scheduledMin: number; actualMin: number; trackedMin: number; hasActual: boolean; costCents: number }>();
  let totalScheduled = 0;
  let totalActual = 0;
  let tracked = 0;
  let totalCostCents = 0;

  for (const s of shifts) {
    const key = s.employeeId;
    if (!byEmployee.has(key)) byEmployee.set(key, { name: s.employee.name, position: s.employee.position, rate: s.employee.hourlyRateCents, scheduledMin: 0, actualMin: 0, trackedMin: 0, hasActual: false, costCents: 0 });
    const e = byEmployee.get(key)!;
    e.scheduledMin += s.scheduledMinutes;
    const recorded = s.timeEntry?.actualMinutes;
    const actualMin = recorded ?? 0;
    if (recorded != null) { e.hasActual = true; e.trackedMin += s.scheduledMinutes; tracked += s.scheduledMinutes; }
    e.actualMin += actualMin;
    const cost = Math.round(((recorded ?? s.scheduledMinutes) / 60) * (s.hourlyRateCents ?? s.employee.hourlyRateCents));
    e.costCents += cost;
    totalScheduled += s.scheduledMinutes;
    totalActual += actualMin;
    totalCostCents += cost;
  }

  return {
    period: { from, to, days },
    netSalesCents,
    totalScheduledHours: totalScheduled / 60,
    /** Null when nobody clocked in: unrecorded, not zero. */
    totalActualHours: tracked > 0 ? totalActual / 60 : null,
    /** Scheduled hours of the shifts that were clocked, to compare with. */
    trackedHours: tracked / 60,
    totalCostCents,
    laborPct: netSalesCents > 0 ? (totalCostCents / netSalesCents) * 100 : null,
    byEmployee: Array.from(byEmployee.values()).sort((a, b) => b.costCents - a.costCents),
  };
}

/** The Monday of the week a business day falls in. */
export function getWeekStart(isoDay: string): Date {
  const d = businessDayFromIso(isoDay);
  const day = d.getUTCDay(); // 0 Sun
  return new Date(d.getTime() + (day === 0 ? -6 : 1 - day) * 86_400_000);
}

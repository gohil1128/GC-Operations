import Link from "next/link";
import { Users, BarChart3 } from "lucide-react";
import { requireCapability } from "@/lib/scope";
import { locationTimezone } from "@/lib/location-tz";
import { listShifts, listEmployees, getWeekStart } from "@/modules/labor/queries";
import { businessDayOrNull, businessDaysWindow, fmtBusinessDate as fmtDate, isoFromBusinessDay, todayIsoIn } from "@/lib/date";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { ScheduleGrid } from "./_components/schedule-grid";

export const dynamic = "force-dynamic";

export default async function LaborPage({ searchParams }: { searchParams: Promise<{ week?: string }> }) {
  const sp = await searchParams;
  const scope = await requireCapability("labor");
  const tz = await locationTimezone(scope.locationId);
  const step = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000);
  const weekStart = getWeekStart(businessDayOrNull(sp.week) ? sp.week! : todayIsoIn(tz));
  const weekEnd = step(weekStart, 6);
  // The week as it is lived where the business is, Monday 00:00 to Sunday
  // midnight, so a late Sunday shift stays in its own week.
  const at = businessDaysWindow(weekStart, weekEnd, tz);
  const [shifts, employees] = await Promise.all([
    listShifts(scope.locationId, at.start, at.end),
    listEmployees(scope.businessId),
  ]);
  const prev = isoFromBusinessDay(step(weekStart, -7));
  const next = isoFromBusinessDay(step(weekStart, 7));
  // Someone who has left still shows in the weeks they worked.
  const onShift = new Set(shifts.map((s) => s.employeeId));

  return (
    <div>
      <PageHeader
        eyebrow="Labor · Schedule"
        title="Labor"
        description={`Schedule · ${fmtDate(weekStart)} – ${fmtDate(weekEnd)}`}
        actions={
          <>
            <Button asChild variant="outline" size="sm"><Link href={`/labor?week=${prev}`}>‹ Prev</Link></Button>
            <Button asChild variant="outline" size="sm"><Link href={`/labor?week=${next}`}>Next ›</Link></Button>
            {/* On a phone the tabs above already go to both. */}
            <Button asChild variant="outline" size="sm" className="max-lg:hidden"><Link href="/labor/employees"><Users className="h-3.5 w-3.5" /> Employees</Link></Button>
            <Button asChild variant="outline" size="sm" className="max-lg:hidden"><Link href="/labor/report"><BarChart3 className="h-3.5 w-3.5" /> Report</Link></Button>
          </>
        }
      />
      <div className="mx-auto max-w-[1400px] px-4 pb-10 pt-5 sm:px-6 lg:px-8">
        <ScheduleGrid
          timezone={tz}
          weekStart={weekStart.toISOString()}
          employees={employees.filter((e) => e.isActive || onShift.has(e.id)).map((e) => ({ id: e.id, name: e.name, position: e.position, rateCents: e.hourlyRateCents, isActive: e.isActive }))}
          shifts={shifts.map((s) => ({
            id: s.id,
            employeeId: s.employeeId,
            employeeName: s.employee.name,
            position: s.position,
            start: s.start.toISOString(),
            end: s.end.toISOString(),
            scheduledMinutes: s.scheduledMinutes,
            // The wage this shift was booked at, as every other screen prices it.
            rateCents: s.hourlyRateCents ?? s.employee.hourlyRateCents,
            actualMinutes: s.timeEntry?.actualMinutes ?? null,
          }))}
        />
      </div>
    </div>
  );
}

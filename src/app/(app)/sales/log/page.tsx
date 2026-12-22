import Link from "next/link";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";
import { prisma } from "@/lib/prisma";
import { requireCapability } from "@/lib/scope";
import { businessDayOrNull, fmtBusinessDate, isoFromBusinessDay, timeInZone } from "@/lib/date";
import { formatMoney } from "@/lib/money";
import { resolveEventScope, listEventOptions } from "@/modules/dashboard/event-scope";
import { getActiveEvent } from "@/modules/events/queries";
import { getSaleLogDay, saleLogPending } from "@/modules/sales/log";
import { PageHeader } from "@/components/page-header";
import { EventControl } from "@/components/dashboard/event-control";
import { StickyToolbar } from "@/components/sticky-toolbar";
import { Button } from "@/components/ui/button";

export const dynamic = "force-dynamic";

const qtyFmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString() : n.toFixed(1));

/*
  The sales log: one day at a time, every sale with the time it was rung up.
  A day at a time because that is how a market is remembered, and it keeps the
  page the size of one day however long the business has traded.
*/
export default async function SalesLogPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [params, scope] = await Promise.all([searchParams, requireCapability("financials")]);
  const activeEvent = await getActiveEvent(scope.businessId);
  const [range, eventOptions, business, pending] = await Promise.all([
    resolveEventScope(scope.businessId, params, activeEvent),
    listEventOptions(scope.businessId),
    prisma.business.findUnique({ where: { id: scope.businessId }, select: { timezone: true } }),
    saleLogPending(scope.businessId, scope.locationId),
  ]);
  const tz = business?.timezone ?? "UTC";
  const asked = Array.isArray(params.day) ? params.day[0] : params.day;
  const log = await getSaleLogDay({ locationId: scope.locationId, eventId: range.eventId, day: businessDayOrNull(asked) });

  const recorded = (d: Date) =>
    `${new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(d)}, ${timeInZone(d, tz)}`;
  const step = (d: Date | null, label: string, Icon: typeof ChevronLeft) =>
    d ? (
      <Link
        href={`/sales/log?event=${range.key}&day=${isoFromBusinessDay(d)}`}
        aria-label={`${label}: ${fmtBusinessDate(d, "MMM d")}`}
        className="lg-press grid h-10 w-10 place-items-center rounded-full bg-muted/60 hover:bg-muted"
      >
        <Icon className="h-4 w-4" />
      </Link>
    ) : (
      <span aria-hidden className="grid h-10 w-10 place-items-center rounded-full text-muted-foreground/40"><Icon className="h-4 w-4" /></span>
    );

  return (
    <div>
      <PageHeader
        eyebrow={range.label}
        title="Sales log"
        description="Every sale with the time it was rung up"
      />
      <StickyToolbar>
        <EventControl events={eventOptions} activeKey={range.key} activeLabel={range.label} basePath="/sales/log" />
        <Button asChild variant="outline" size="sm" className="max-sm:h-10 max-sm:w-10 max-sm:rounded-full max-sm:border-0 max-sm:bg-transparent max-sm:px-0 max-sm:text-muted-foreground">
          <a href="/api/exports/sales-log" download aria-label="Download the sales log as CSV">
            <Download className="h-4 w-4 sm:h-3.5 sm:w-3.5" /><span className="max-sm:sr-only">CSV</span>
          </a>
        </Button>
      </StickyToolbar>

      <div className="mx-auto max-w-3xl space-y-4 px-4 pb-12 pt-5 sm:px-6">
        {pending && (
          <p className="text-xs text-muted-foreground">
            Some older days do not have their sale times yet. They are added each time you{" "}
            <Link href="/settings/integrations" className="text-brand-ink hover:underline">sync Square</Link>.
          </p>
        )}

        {!log.day ? (
          <div className="rounded-3xl bg-card p-8 text-center text-sm text-muted-foreground">
            No sale times here yet. They arrive with the next Square sync.
          </div>
        ) : (
          <>
            <div className="flex items-center gap-3">
              {step(log.older, "Earlier day", ChevronLeft)}
              <div className="min-w-0 flex-1 text-center">
                <h2 className="truncate text-[15px] font-semibold">{fmtBusinessDate(log.day, "EEE, MMM d, yyyy")}</h2>
                <p className="num mt-1 truncate text-xs text-muted-foreground">
                  {log.saleCount} sale{log.saleCount === 1 ? "" : "s"}
                  {log.sales.length > log.saleCount && ` · ${log.sales.length - log.saleCount} refund${log.sales.length - log.saleCount === 1 ? "" : "s"}`} · {qtyFmt(log.itemCount)} items · {formatMoney(log.netSalesCents)}
                </p>
              </div>
              {step(log.newer, "Later day", ChevronRight)}
            </div>

            <ul className="bento divide-y divide-border-soft/60">
              {log.sales.map((s) => (
                <li key={s.orderId} className="flex gap-4 px-4 py-3 sm:px-5">
                  <time dateTime={s.soldAt.toISOString()} className="num w-16 shrink-0 text-sm font-medium leading-6">
                    {timeInZone(s.soldAt, tz)}
                  </time>
                  <div className="min-w-0 flex-1">
                    {s.lines.map((l) => (
                      <div key={l.key} className="text-sm leading-6">
                        <span className="num text-muted-foreground">{qtyFmt(l.qty)} ×</span> {l.itemName}
                      </div>
                    ))}
                    <div className="text-[11px] leading-4 text-muted-foreground">{s.isRefund && "Refund · "}Recorded {recorded(s.recordedAt)}</div>
                  </div>
                  <span className={`num shrink-0 text-sm font-semibold leading-6 ${s.netSalesCents < 0 ? "text-destructive" : ""}`}>
                    {formatMoney(s.netSalesCents)}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-center text-[11px] text-muted-foreground">Times are in {tz.replace(/_/g, " ")}.</p>
          </>
        )}
      </div>
    </div>
  );
}

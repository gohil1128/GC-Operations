import { prisma } from "@/lib/prisma";
import { cn } from "@/lib/utils";
import { EventMark } from "@/components/event-mark";
import { AttachmentViewer, AttachmentMark } from "@/components/attachment-viewer";
import Link from "next/link";
import { AlertTriangle, FileText, ArrowUpDown, ArrowUp, ArrowDown } from "lucide-react";
import { requireCapability } from "@/lib/scope";
import { shareOf } from "@/lib/split";
import { getActiveEvent, listAllEvents } from "@/modules/events/queries";
import { listInvoices, listSuppliersForInvoice } from "@/modules/invoices/queries";
import { PageHeader } from "@/components/page-header";
import { SectionTabs } from "@/components/shell/section-tabs";
import { Dismissible } from "@/components/dismissible";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { TableOnDesktop } from "@/components/mobile-list";
import { DeleteButton } from "@/components/delete-button";
import { deleteInvoiceAction } from "@/modules/invoices/actions";
import { ReopenInvoiceButton } from "../_components/reopen-invoice-button";
import { InvoiceFilters } from "./_components/invoice-filters";
import { ExportInvoicesButton } from "./_components/export-invoices-button";
import { StatTile, StatTileRow } from "@/components/stat-tile";
import { formatMoney } from "@/lib/money";
import { isBelowSubtotal } from "@/modules/invoices/checks";
import { fmtBusinessDate as fmtDate, safeDateParam } from "@/lib/date";

export const dynamic = "force-dynamic";

type SortKey = "invoiceDate" | "supplier" | "total" | "status";
type SortDir = "asc" | "desc";

export default async function InvoicesPage({
  searchParams,
}: {
  searchParams: Promise<{ supplier?: string; event?: string; status?: string; number?: string; from?: string; to?: string; untagged?: string; sort?: SortKey; dir?: SortDir }>;
}) {
  const sp = await searchParams;
  const scope = await requireCapability("purchasing");
  const activeEvent = await getActiveEvent(scope.businessId);

  const onlyUntagged = sp.untagged === "1";

  // The header's event switcher scopes this page too (it's in EVENT_SCOPED),
  // via a cookie rather than the URL. This page's own filter bar overrides it
  // explicitly: a real event id narrows further, and "all" is a sentinel for
  // "show every event even though the header has one active" — without a
  // distinguishable value for that, there would be no way to widen back out
  // from this filter bar alone; you'd have to go find the header dropdown.
  // No `?event=` at all means "defer to the cookie", same as before this
  // filter existed.
  const explicitEvent = sp.event;
  const eventIdFilter =
    explicitEvent === "all" ? null : explicitEvent ? explicitEvent : (activeEvent?.id ?? null);

  const filters = {
    supplierId: sp.supplier,
    // Untagged means "belongs to no event", so an event scope would make the
    // view empty by construction.
    eventId: onlyUntagged ? null : eventIdFilter,
    status: (sp.status as "open" | "closed" | "all" | undefined) ?? "all",
    invoiceNumber: sp.number,
    from: safeDateParam(sp.from),
    to: safeDateParam(sp.to),
  };


  const [allInvoices, suppliers, events, untaggedCount] = await Promise.all([
    listInvoices(scope.locationId, filters),
    listSuppliersForInvoice(scope.businessId),
    listAllEvents(scope.businessId),
    // Counted on its own: with an event picked in the header the list holds only
    // that event's bills, so counting there always said none were untagged.
    prisma.invoice.count({ where: { locationId: scope.locationId, eventId: null, appliesToAllEvents: false } }),
  ]);
  const invoices = onlyUntagged ? allInvoices.filter((i) => !i.event && !i.appliesToAllEvents) : allInvoices;

  const sortKey: SortKey = (sp.sort as SortKey) ?? "invoiceDate";
  const sortDir: SortDir = (sp.dir as SortDir) ?? "desc";
  const sorted = [...invoices].sort((a, b) => {
    const sign = sortDir === "asc" ? 1 : -1;
    switch (sortKey) {
      case "supplier": return sign * a.supplier.name.localeCompare(b.supplier.name);
      case "total": return sign * (a.totalCents - b.totalCents);
      case "status": {
        const av = a.closedAt ? 1 : 0; const bv = b.closedAt ? 1 : 0;
        return sign * (av - bv);
      }
      case "invoiceDate":
      default:
        return sign * (a.invoiceDate.getTime() - b.invoiceDate.getTime());
    }
  });

  /*
    Filtered to one event, a shared ("all events") invoice counts at that
    event's share — the same figure the event's P&L uses — not at full value,
    which made the list total disagree with the statement.
  */
  const ordered = [...events].sort((x, y) => x.startDate.getTime() - y.startDate.getTime() || (x.id < y.id ? -1 : 1));
  const shareIdx = eventIdFilter ? ordered.findIndex((e) => e.id === eventIdFilter) : -1;
  const counted = (i: (typeof sorted)[number]) =>
    shareIdx >= 0 && i.appliesToAllEvents ? shareOf(i.totalCents, ordered.length, shareIdx) : i.totalCents;
  const totalSpend = sorted.reduce((a, i) => a + counted(i), 0);
  const openInvoices = sorted.filter((i) => !i.closedAt);
  const openTotal = openInvoices.reduce((a, i) => a + counted(i), 0);
  /*
    Bills that came to less than the goods on them. Almost always a rebate in
    the wrong box, and until now completely invisible: the total is computed,
    so nothing ever compared it to the subtotal it was derived from. Counted
    across every invoice rather than the filtered set, because a figure that
    only appears under the right filter is a figure nobody finds.
  */
  const belowSubtotal = allInvoices.filter(isBelowSubtotal);
  // Oldest still-open bill — the schema has no due date, so this is the real
  // stand-in for "what has been sitting unpaid longest".
  const oldestOpen = [...openInvoices].sort(
    (a, b) => a.invoiceDate.getTime() - b.invoiceDate.getTime(),
  )[0];
  const activeFilterCount =
    (filters.supplierId ? 1 : 0) +
    (filters.status && filters.status !== "all" ? 1 : 0) +
    (filters.invoiceNumber ? 1 : 0) +
    (filters.from ? 1 : 0) +
    (filters.to ? 1 : 0) +
    // Only counts an explicit choice made on this page — not an event that's
    // merely inherited from the header's cookie, which isn't "filtered" in a
    // sense this page's own Clear button could undo.
    (explicitEvent ? 1 : 0);

  const buildSortHref = (key: SortKey) => {
    const params = new URLSearchParams();
    if (filters.supplierId) params.set("supplier", filters.supplierId);
    if (filters.status && filters.status !== "all") params.set("status", filters.status);
    if (filters.invoiceNumber) params.set("number", filters.invoiceNumber);
    if (filters.from) params.set("from", filters.from);
    if (filters.to) params.set("to", filters.to);
    // Preserves the "all" sentinel as well as a real id — sorting shouldn't
    // silently widen the view back to the header's active event.
    if (explicitEvent) params.set("event", explicitEvent);
    if (onlyUntagged) params.set("untagged", "1");
    params.set("sort", key);
    params.set("dir", sortKey === key && sortDir === "desc" ? "asc" : "desc");
    return `/purchasing/invoices?${params.toString()}`;
  };

  const ariaSort = (k: SortKey): "ascending" | "descending" | "none" =>
    sortKey !== k ? "none" : sortDir === "asc" ? "ascending" : "descending";

  const SortIcon = ({ k }: { k: SortKey }) =>
    sortKey !== k ? <ArrowUpDown className="inline h-3 w-3 ml-1 opacity-40" /> :
      sortDir === "asc" ? <ArrowUp className="inline h-3 w-3 ml-1" /> : <ArrowDown className="inline h-3 w-3 ml-1" />;

  return (
    <div>
      <SectionTabs hub="invoices" role={scope.role} />
      <PageHeader
        eyebrow="Purchasing · Invoices"
        title="Invoice tracking"
        description={`${sorted.length} invoice${sorted.length === 1 ? "" : "s"}${activeFilterCount > 0 ? " (filtered)" : ""} · ${formatMoney(totalSpend)} total`}
        actions={
          <>
            <ExportInvoicesButton count={sorted.length} />
            <Button asChild variant="outline" size="sm" className="max-sm:hidden"><Link href="/purchasing">All purchasing</Link></Button>
          </>
        }
      />
      <div className="mx-auto max-w-[1400px] px-4 pb-10 pt-5 sm:px-6 lg:px-8 space-y-4">
        {/* Phone: one slim line of figures. The four tiles are desktop only. */}
        <div className="grid grid-cols-3 gap-2 lg:hidden">
          <div className="min-w-0 rounded-2xl bg-card px-3 py-2">
            <div className="text-[11px] text-muted-foreground">Total</div>
            <div className="num truncate text-[15px] font-semibold">{formatMoney(totalSpend)}</div>
          </div>
          <div className="min-w-0 rounded-2xl bg-card px-3 py-2">
            <div className="text-[11px] text-muted-foreground">Open · {openInvoices.length}</div>
            <div className="num truncate text-[15px] font-semibold">{formatMoney(openTotal)}</div>
          </div>
          <Link
            href={untaggedCount > 0 ? "/purchasing/invoices?untagged=1" : "/purchasing/invoices"}
            className={cn("min-w-0 rounded-2xl px-3 py-2", untaggedCount > 0 ? "bg-warning-muted text-warning-ink" : "bg-card")}
          >
            <div className="text-[11px] opacity-75">No event</div>
            <div className="num text-[15px] font-semibold">{untaggedCount}</div>
          </Link>
        </div>

        <StatTileRow className="hidden lg:grid">
          <StatTile
            label={activeFilterCount > 0 || eventIdFilter ? "Total shown" : "Total, all invoices"}
            value={formatMoney(totalSpend)}
            meta={`${sorted.length} invoice${sorted.length === 1 ? "" : "s"}`}
          />
          <StatTile
            label="Open"
            value={formatMoney(openTotal)}
            meta={`${openInvoices.length} invoice${openInvoices.length === 1 ? "" : "s"}`}
          />
          <StatTile
            label="Oldest open"
            value={oldestOpen ? fmtDate(oldestOpen.invoiceDate, oldestOpen.invoiceDate.getUTCFullYear() === new Date().getUTCFullYear() ? "MMM d" : "MMM d, yyyy") : "—"}
            meta={oldestOpen ? oldestOpen.supplier.name : "nothing open"}
          />
          <StatTile
            variant="amber"
            label="No event"
            value={untaggedCount}
            action={
              untaggedCount > 0 ? (
                <Button asChild size="sm"><Link href="/purchasing/invoices?untagged=1">Tag them</Link></Button>
              ) : undefined
            }
          />
        </StatTileRow>

        {belowSubtotal.length > 0 && (
          <Dismissible
            id={`invoices-below-subtotal:${belowSubtotal.map((i) => i.id).sort().join(",")}`}
            spacing="pt-0"
            label="Dismiss this notice"
            className="items-start gap-3 rounded-[18px] border border-warning-border bg-warning-muted px-4 py-3 text-xs text-warning-ink"
          >
            <AlertTriangle className="mt-1 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold">
                {belowSubtotal.length} invoice{belowSubtotal.length === 1 ? "" : "s"} total less
                than the goods on {belowSubtotal.length === 1 ? "it" : "them"}
              </p>
              <p className="leading-relaxed opacity-90">
                The total is worked out as amount before tax, plus GST, PST and shipping, less the
                rebate — so a total under the subtotal means the rebate is bigger than the tax and
                shipping put together. Right for a discounted bill, wrong for a rebate typed into
                the wrong box, and these go into cost of goods either way.{" "}
                {belowSubtotal.slice(0, 6).map((i, n) => (
                  <span key={i.id}>
                    {n > 0 && ", "}
                    <Link
                      href={`/purchasing/invoices/${i.id}`}
                      className="font-medium underline underline-offset-2"
                    >
                      {i.supplier.name}
                    </Link>
                  </span>
                ))}
                {belowSubtotal.length > 6 && <> and {belowSubtotal.length - 6} more</>}.
              </p>
            </div>
          </Dismissible>
        )}

        {/* Keyed to the resolved event: if the header's cookie changes (its
            own switcher does a router.refresh(), not a URL change), this
            form's mounted state wouldn't otherwise pick up the new default —
            the key forces a remount so "All events" never shows stale next to
            an actually-narrower list. */}
        <InvoiceFilters
          key={`ev:${eventIdFilter ?? "all"}`}
          suppliers={suppliers}
          events={events}
          initialEventId={eventIdFilter ?? "all"}
        />
        {onlyUntagged && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-warning/25 bg-warning-muted px-3 py-2 text-xs">
            <span>
              Showing only invoices <span className="font-semibold">not tagged to any event</span>.
              Open each one and pick an event from the event dropdown.
            </span>
            <Link href="/purchasing/invoices" className="underline text-warning-foreground shrink-0">Clear filter</Link>
          </div>
        )}

        <TableOnDesktop className="bento overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead aria-sort={ariaSort("supplier")}><Link href={buildSortHref("supplier")} className="hover:text-foreground">Supplier<SortIcon k="supplier" /></Link></TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Category</TableHead>
                <TableHead aria-sort={ariaSort("invoiceDate")}><Link href={buildSortHref("invoiceDate")} className="hover:text-foreground">Date<SortIcon k="invoiceDate" /></Link></TableHead>
                <TableHead className="max-2xl:hidden">Received</TableHead>
                <TableHead className="text-right">Items</TableHead>
                <TableHead className="text-right">Subtotal</TableHead>
                <TableHead className="text-right" aria-sort={ariaSort("total")}><Link href={buildSortHref("total")} className="hover:text-foreground">Total<SortIcon k="total" /></Link></TableHead>
                <TableHead aria-sort={ariaSort("status")}><Link href={buildSortHref("status")} className="hover:text-foreground">Status<SortIcon k="status" /></Link></TableHead>
                <TableHead className="max-2xl:hidden">Created by</TableHead>
                <TableHead className="text-center">Photo</TableHead>
                <TableHead className="w-12" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {sorted.map((i) => (
                <TableRow key={i.id}>
                  <TableCell className="min-w-[132px] font-medium">
                    <Link href={`/purchasing/invoices/${i.id}`} className="hover:underline">
                      {i.supplier.name}
                    </Link>
                    {i.mailMessage && (
                        <Badge variant="muted" className="ml-2 align-middle" title="Logged from an email — check it against the attached document">
                          Email
                        </Badge>
                      )}
                  </TableCell>
                  <TableCell>
                    {i.appliesToAllEvents ? (
                      <Badge variant="brand">All events</Badge>
                    ) : i.event ? (
                      <span className="flex max-w-[180px] items-center gap-2 text-xs" title={i.event.name}>
                        <EventMark name={i.event.name} size="xs" />
                        <span className="truncate">{i.event.name}</span>
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    {i.category ? <span className="block max-w-[140px] truncate text-xs text-muted-foreground" title={i.category}>{i.category}</span> : <span className="text-xs text-muted-foreground">—</span>}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground">{fmtDate(i.invoiceDate)}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground max-2xl:hidden">{fmtDate(i.dateReceived)}</TableCell>
                  <TableCell className="text-right num">{i._count.items}</TableCell>
                  <TableCell className="text-right num">{formatMoney(i.subtotalCents)}</TableCell>
                  <TableCell className="text-right num font-medium">
                    {isBelowSubtotal(i) ? (
                      <span className="inline-flex items-center gap-2 text-warning" title="Total is under the amount before tax — check the rebate">
                        <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                        <span className="sr-only">Under the amount before tax — </span>
                        {formatMoney(i.totalCents)}
                      </span>
                    ) : (
                      formatMoney(i.totalCents)
                    )}
                  </TableCell>
                  <TableCell>
                    {i.closedAt ? (
                      <div className="flex items-center gap-2">
                        <Badge variant="success">Closed</Badge>
                        <ReopenInvoiceButton id={i.id} />
                      </div>
                    ) : (
                      <Badge variant="muted">Open</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground max-2xl:hidden">{i.createdBy.name}</TableCell>
                  <TableCell className="text-center">
                    {i.hasImage ? (
                      <AttachmentViewer
                        invoiceId={i.id}
                        label={`View the ${i.supplier.name} invoice`}
                        title={`${i.supplier.name} · ${fmtDate(i.invoiceDate)}`}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-md text-brand hover:bg-brand/10 transition-colors"
                      >
                        <AttachmentMark className="h-[18px] w-[18px]" />
                        {i.fileCount > 1 && <span className="num ml-1 text-[11px] font-semibold">{i.fileCount}</span>}
                      </AttachmentViewer>
                    ) : (
                      <span className="text-2xs text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell>
                    <DeleteButton
                      action={deleteInvoiceAction.bind(null, i.id)}
                      itemLabel="invoice"
                      itemName={`${i.supplier.name} · ${fmtDate(i.invoiceDate)}`}
                      confirmText={`This will delete the ${i.supplier.name} invoice from ${fmtDate(i.invoiceDate)} and REVERSE its inventory impact (subtract ${i._count.items} items' quantities from on-hand).`}
                    />
                  </TableCell>
                </TableRow>
              ))}
              {sorted.length === 0 && (
                <TableRow>
                  <TableCell colSpan={12} className="text-center text-sm text-muted-foreground py-10">
                    <FileText className="h-6 w-6 mx-auto mb-2 opacity-40" />
                    {activeFilterCount > 0
                      ? "No invoices match the current filters. Adjust filters above."
                      : <>No invoices yet. Use <Link href="/purchasing" className="underline">Purchasing → New invoice</Link> to create one.</>
                    }
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableOnDesktop>

        {/* Phone: a plain list, newest first on screen. Each row is one tap to the
            invoice, where the photo, re-open and delete live. */}
        <div className="overflow-hidden rounded-3xl bg-card lg:hidden">
          {sorted.map((i, n) => (
            <div key={i.id} className={cn("flex items-center", n > 0 && "border-t border-border-soft")}>
            <Link
              href={`/purchasing/invoices/${i.id}`}
              className="lg-press flex min-w-0 flex-1 items-center gap-3 py-3 pl-4 pr-2"
            >
              {i.event && !i.appliesToAllEvents ? (
                <EventMark name={i.event.name} size="md" />
              ) : (
                <span aria-hidden className="grid h-8 min-w-8 shrink-0 place-items-center rounded-[10px] bg-muted text-muted-foreground">
                  <FileText className="h-4 w-4" />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold leading-tight">{i.supplier.name}</span>
                <span className="mt-1 block truncate text-xs text-muted-foreground">
                  {fmtDate(i.invoiceDate)}
                  {i.appliesToAllEvents ? " · All events" : i.event ? ` · ${i.event.name}` : " · No event"}
                  {i.category ? ` · ${i.category}` : ""}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className={cn("num block text-[15px] font-semibold", isBelowSubtotal(i) && "text-warning")}>{formatMoney(i.totalCents)}</span>
                <span className={cn("block text-[11px]", i.closedAt ? "text-muted-foreground" : "font-medium text-brand-ink")}>
                  {i.closedAt ? "Closed" : "Open"}{i.mailMessage ? " · Email" : ""}
                </span>
              </span>
            </Link>
            {/* The attached photo or PDF, one tap from the list, viewed in place. */}
            {i.hasImage ? (
              <AttachmentViewer
                invoiceId={i.id}
                label={`View the ${i.supplier.name} invoice`}
                title={`${i.supplier.name} · ${fmtDate(i.invoiceDate)}`}
                className="mr-2 grid h-10 w-10 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <span className="relative">
                  <AttachmentMark className="h-5 w-5" />
                  {i.fileCount > 1 && (
                    <span className="num absolute -right-2 -top-1.5 rounded-full bg-card px-1 text-[11px] font-semibold leading-tight text-foreground ring-1 ring-border-soft">{i.fileCount}</span>
                  )}
                </span>
              </AttachmentViewer>
            ) : (
              <span aria-hidden className="mr-2 w-10 shrink-0" />
            )}
            </div>
          ))}
          {sorted.length === 0 && (
            <div className="px-4 py-10 text-center text-sm text-muted-foreground">
              <FileText className="mx-auto mb-2 h-6 w-6 opacity-40" />
              {activeFilterCount > 0
                ? "No invoices match the current filters."
                : <>No invoices yet. Use <Link href="/purchasing" className="underline">Purchasing → New invoice</Link> to create one.</>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

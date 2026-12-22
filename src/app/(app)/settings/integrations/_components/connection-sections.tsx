import { redirect } from "next/navigation";
import { requireCapability } from "@/lib/scope";
import { listActiveEvents } from "@/modules/events/queries";
import { listImportedDays } from "@/modules/imports/queries";
import { listItemCatalog } from "@/modules/items/queries";
import { listItemRecipeLinks } from "@/modules/items/costing";
import { listRecipes } from "@/modules/recipes/queries";
import { fmtBusinessDate as fmtDate } from "@/lib/date";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SquareSalesSummaryImporter } from "./square-sales-summary-importer";
import { SquareItemSummaryImporter } from "./square-item-summary-importer";
import { ImportedDataManager } from "./imported-data-manager";
import { ItemsManager } from "./items-manager";
import { EmailInvoicesCard } from "./email-invoices-card";
import { SquareSyncCard } from "./square-sync-card";
import { can } from "@/lib/permissions";


// "Sync now" and "Scan now" are server actions, and run inside this page's
// function, so they get this page's time limit. Both budget themselves well
// inside a minute; the platform default would cut them off first.


/** The connection settings, or just one of them when `only` names it. */
export async function ConnectionSections({
  params,
  only,
}: {
  params: Record<string, string | string[] | undefined>;
  only?: string;
}) {
  const show = (id: string) => !only || only === id;
  const scope = await requireCapability("settings");
  const mailFlash = typeof params.mail === "string" ? params.mail : undefined;
  const squareFlash = typeof params.square === "string" ? params.square : undefined;
  const events = await listActiveEvents(scope.businessId);
  const eventProps = events.map((e) => ({ id: e.id, name: e.name, color: e.color }));
  const broadway = events.find((e) => /broadway/i.test(e.name));
  const defaultEventId = broadway?.id;

  const importedDays = await listImportedDays(scope.locationId);
  const [itemCatalog, itemLinks, recipes] = await Promise.all([
    listItemCatalog(scope.locationId),
    listItemRecipeLinks(scope.locationId),
    listRecipes(scope.businessId),
  ]);
  const linkByName = new Map(itemLinks.map((l) => [l.itemName, l.recipeId]));
  const itemRows = itemCatalog.map((i) => ({
    itemName: i.itemName,
    category: i.category,
    qty: i.qty,
    netSalesDollars: i.netSalesCents / 100,
    dayCount: i.dayCount,
    recipeId: linkByName.get(i.itemName) ?? null,
  }));
  // Plate cost is the whole batch; what a sold unit costs is that over the
  // recipe's yield, which is the number worth showing next to a menu item.
  const recipeOptions = recipes.map((r) => ({
    id: r.id,
    name: r.name,
    unitCostCents: Math.round(r.plateCostCents / (r.yieldQty > 0 ? r.yieldQty : 1)),
  }));
  const managerDays = importedDays.map((d) => ({
    iso: d.iso,
    label: fmtDate(d.businessDate),
    netSalesDollars: d.netSalesCents / 100,
    guestCount: d.guestCount,
    itemCount: d.itemCount,
    itemQty: d.itemQty,
    source: d.source,
    event: d.event,
  }));
  // Group imported days by event for the quick-delete chips.
  const eventGroupMap = new Map<string, { id: string; name: string; color: string | null; days: number; netDollars: number }>();
  for (const d of importedDays) {
    if (!d.event) continue;
    const g = eventGroupMap.get(d.event.id) ?? { id: d.event.id, name: d.event.name, color: d.event.color, days: 0, netDollars: 0 };
    g.days += 1;
    g.netDollars += d.netSalesCents / 100;
    eventGroupMap.set(d.event.id, g);
  }
  const eventGroups = [...eventGroupMap.values()];

  return (
    <>

        {show("square") && <SquareSyncCard businessId={scope.businessId} flash={squareFlash} />}

        {show("email-invoices") && <EmailInvoicesCard businessId={scope.businessId} flash={mailFlash} canReview={can(scope.role, "purchasing")} />}

        {show("sales-summary-csv") && (
        <Card id="sales-summary-csv" data-settings-section>
          <CardHeader>
            <CardTitle>
              Square Sales Summary CSV
              <Badge variant="muted" className="ml-2">Manual upload</Badge>
            </CardTitle>
            <CardDescription>
              Upload Square&apos;s <em>Sales Summary</em> page export — the one-day report with
              <strong> Net sales, Tips, Taxes, Cash, Card</strong> and total transactions. Pick the
              business date (auto-guessed from the filename); we&apos;ll create the daily totals AND
              pre-fill that day&apos;s cash close split.
              {broadway && <span className="block mt-1 text-brand-ink">Defaults to your &quot;{broadway.name}&quot; event.</span>}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SquareSalesSummaryImporter events={eventProps} defaultEventId={defaultEventId} />
          </CardContent>
        </Card>
        )}

        {show("item-sales-csv") && (
        <Card id="item-sales-csv" data-settings-section>
          <CardHeader>
            <CardTitle>
              Square Item Sales Summary CSV
              <Badge variant="muted" className="ml-2">Manual upload</Badge>
            </CardTitle>
            <CardDescription>
              Upload Square&apos;s <em>Item Sales</em> export — one row per item with totals for
              the day. Pick the business date; we&apos;ll create per-item rows so the dashboard
              shows what sold and roll them up into a DailySales record.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SquareItemSummaryImporter events={eventProps} defaultEventId={defaultEventId} />
          </CardContent>
        </Card>
        )}

        {show("imported-data") && (
        <Card id="imported-data" data-settings-section className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Imported days <Badge variant="muted" className="ml-2">Tag · Delete</Badge></CardTitle>
            <CardDescription>
              Every synced or imported sales day at this location. Give a day an event (one at a time or a whole range), delete a day, wipe a whole event,
              or clear everything to re-import from scratch. Deleting here removes sales totals and
              item rollups (your events themselves stay).
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ImportedDataManager days={managerDays} eventGroups={eventGroups} events={events.map((e) => ({ id: e.id, name: e.name }))} />
          </CardContent>
        </Card>
        )}

        {show("items-categories") && (
        <Card id="items-categories" data-settings-section className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Items &amp; categories <Badge variant="brand" className="ml-2">Categorize</Badge></CardTitle>
            <CardDescription>
              Every item from your imported sales. Assign each one to a category — Hot Chai,
              Cold Chais, Food, Tips, or Other — and the dashboard&apos;s category breakdown updates
              automatically. Items that came in as &quot;Uncategorized&quot; or &quot;Custom Amount&quot;
              default to <strong>Other</strong>. You can also delete an item&apos;s sales here.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <ItemsManager items={itemRows} recipes={recipeOptions} />
          </CardContent>
        </Card>
        )}

        {!only && (<>
        <Card>
          <CardHeader>
            <CardTitle>QuickBooks export <Badge variant="muted" className="ml-2">Placeholder</Badge></CardTitle>
            <CardDescription>Push sales + purchase data into QuickBooks Online</CardDescription>
          </CardHeader>
          <CardContent><Button variant="outline" size="sm" disabled>Connect QuickBooks</Button></CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Payroll export <Badge variant="muted" className="ml-2">Placeholder</Badge></CardTitle>
            <CardDescription>Export hours into Gusto or ADP</CardDescription>
          </CardHeader>
          <CardContent><Button variant="outline" size="sm" disabled>Connect Gusto</Button></CardContent>
        </Card>
        </>)}
    </>
  );
}

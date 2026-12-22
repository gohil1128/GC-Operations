"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Trash2, Plus, AlertTriangle } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UnitSelect } from "@/components/ui/unit-select";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { formatMoney, formatUnitCost } from "@/lib/money";
import { lineCost, type Conversion } from "@/lib/bom-cost";
import { unitLabel } from "@/lib/units";
import { updateBomAction } from "@/modules/recipes/actions";
import { toast } from "@/components/ui/use-toast";

// `unit` is the recipe unit; `stockUnit` is how the ingredient is priced.
type Item = { ingredientId: string; name: string; stockUnit: string; unit: string; qty: number; avgCostCents: number; conversions: Conversion[] };
type Catalog = { id: string; name: string; unit: string; avgCostCents: number; conversions: Conversion[] }[];

// Priced by the same function as the saved recipe, own conversions included,
// so the figure here and the figure after saving are one figure.
const costOf = (it: Item) =>
  lineCost({ qty: it.qty, unit: it.unit, ingredient: { unit: it.stockUnit, avgCostCents: it.avgCostCents, conversions: it.conversions } });

export function BomEditor({ recipeId, initial, catalog }: { recipeId: string; initial: Item[]; catalog: Catalog }) {
  const [items, setItems] = React.useState<Item[]>(initial);
  const [pickerId, setPickerId] = React.useState<string>("");
  const [pending, start] = React.useTransition();
  const router = useRouter();

  const totalCents = Math.round(items.reduce((acc, it) => acc + costOf(it).cents, 0));
  const anyIncompatible = items.some((it) => it.qty > 0 && !costOf(it).priced);

  const add = () => {
    if (!pickerId) return;
    if (items.some((i) => i.ingredientId === pickerId)) return;
    const cat = catalog.find((c) => c.id === pickerId);
    if (!cat) return;
    setItems([...items, { ingredientId: cat.id, name: cat.name, stockUnit: cat.unit, unit: cat.unit, qty: 0, avgCostCents: cat.avgCostCents, conversions: cat.conversions }]);
    setPickerId("");
  };

  const remove = (id: string) => setItems(items.filter((i) => i.ingredientId !== id));
  const setQty = (id: string, qty: string) => {
    const n = Number(qty);
    setItems(items.map((i) => (i.ingredientId === id ? { ...i, qty: isNaN(n) ? 0 : n } : i)));
  };
  const setUnit = (id: string, unit: string) =>
    setItems(items.map((i) => (i.ingredientId === id ? { ...i, unit } : i)));

  const save = () =>
    start(async () => {
      try {
        await updateBomAction(recipeId, {
          items: items.map((i) => ({ ingredientId: i.ingredientId, qty: i.qty, unit: i.unit })),
        });
        toast({ title: "Recipe saved" });
        router.refresh();
      } catch (err: any) {
        toast({ title: "Save failed", description: String(err?.message ?? err), variant: "destructive" });
      }
    });

  return (
    <div className="space-y-3">
      {/* One block per ingredient on a phone, one line on a desktop. It was a
          table everywhere, and at 390px the quantity box was squeezed to a dot. */}
      <ul className="divide-y divide-border-soft">
        {items.map((it) => {
          const lc = costOf(it);
          const incompatible = it.qty > 0 && !lc.priced;
          return (
            <li key={it.ingredientId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 py-3 lg:grid-cols-[minmax(0,1fr)_112px_160px_96px_40px]">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{it.name}</div>
                <div className="text-xs text-muted-foreground">{formatUnitCost(it.avgCostCents)} per {unitLabel(it.stockUnit)}</div>
              </div>
              <div className="num text-right text-sm font-medium lg:order-4">
                {incompatible ? <span className="inline-flex items-center gap-1 text-warning"><AlertTriangle className="h-3.5 w-3.5" aria-hidden /> No price</span> : formatMoney(Math.round(lc.cents))}
              </div>
              <div className="col-span-2 flex items-center gap-2 lg:contents">
                <Input
                  type="number" inputMode="decimal" step="any" min="0" value={it.qty} aria-label={`Quantity of ${it.name}`}
                  onChange={(e) => setQty(it.ingredientId, e.target.value)} className="num h-10 w-28 shrink-0 text-right lg:order-2 lg:w-full"
                />
                <div className="min-w-0 flex-1 lg:order-3"><UnitSelect value={it.unit} onValueChange={(u) => setUnit(it.ingredientId, u)} /></div>
                <Button variant="ghost" size="icon" onClick={() => remove(it.ingredientId)} aria-label={`Remove ${it.name}`} className="shrink-0 lg:order-5">
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </li>
          );
        })}
        {items.length === 0 && <li className="py-6 text-center text-sm text-muted-foreground">No ingredients yet. Add one below.</li>}
      </ul>

      {anyIncompatible && (
        <div className="flex items-start gap-2 rounded-md border border-warning/25 bg-warning-muted p-2 text-xs text-warning-foreground">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-1 text-warning" />
          <span>
            Some lines use a unit that can&apos;t be turned into the ingredient&apos;s stock unit (a volume
            of something stocked by weight, say), so they add nothing to the cost. Pick a unit of the same kind.
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-[200px]">
          <Select value={pickerId} onValueChange={setPickerId}>
            <SelectTrigger><SelectValue placeholder="Pick an ingredient to add" /></SelectTrigger>
            <SelectContent>
              {catalog
                .filter((c) => !items.some((i) => i.ingredientId === c.id))
                .map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.name} ({unitLabel(c.unit)}) · {formatUnitCost(c.avgCostCents)}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </div>
        <Button variant="outline" onClick={add} disabled={!pickerId}><Plus className="h-3.5 w-3.5" /> Add</Button>
        <div className="ml-auto flex items-center gap-3">
          <div className="text-sm">
            <span className="text-muted-foreground">Batch cost </span>
            <span className="font-semibold num">{formatMoney(totalCents)}</span>
          </div>
          <Button onClick={save} disabled={pending}>{pending ? "Saving..." : "Save"}</Button>
        </div>
      </div>
    </div>
  );
}

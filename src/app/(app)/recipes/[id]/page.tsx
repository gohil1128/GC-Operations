import { notFound } from "next/navigation";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireCapability } from "@/lib/scope";
import { getRecipe, listIngredientsForPicker } from "@/modules/recipes/queries";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { formatMoney, formatPercent } from "@/lib/money";
import { foodCost } from "@/modules/recipes/food-cost";
import { BomEditor } from "../_components/bom-editor";

export const dynamic = "force-dynamic";

export default async function RecipeDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const scope = await requireCapability("inventory");
  const [r, ings] = await Promise.all([getRecipe(scope.businessId, id), listIngredientsForPicker(scope.businessId)]);
  if (!r) notFound();
  const fc = foodCost(r);
  const each = Math.round(fc.unitCents);
  return (
    <div>
      <PageHeader
        title={r.name}
        description={`${r.category ?? "—"} · yields ${r.yieldQty} ${r.yieldUnit}`}
        actions={
          <Button asChild variant="outline" size="sm"><Link href="/recipes"><ArrowLeft className="h-3.5 w-3.5" /> All recipes</Link></Button>
        }
      />
      <div className="mx-auto max-w-[1400px] px-4 pb-10 pt-5 sm:px-6 lg:px-8 grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card className="lg:col-span-1">
          <CardHeader><CardTitle>Costing</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            <Row label="Menu price" value={formatMoney(r.menuPriceCents)} />
            {r.yieldQty > 1 && <Row label={`Batch of ${r.yieldQty}`} value={formatMoney(r.plateCostCents)} />}
            <Row label="Cost each" value={formatMoney(each)} />
            <Row label="Margin each" value={fc.pct === null ? "—" : formatMoney(r.menuPriceCents - each)} />
            <Row label="Food cost" value={<Badge variant={fc.tone}>{fc.pct === null ? fc.why : formatPercent(fc.pct)}</Badge>} />
            <Row label="Status" value={r.isActive ? <Badge variant="success">Active</Badge> : <Badge variant="muted">Inactive</Badge>} />
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Ingredients</CardTitle></CardHeader>
          <CardContent>
            <BomEditor
              recipeId={r.id}
              initial={r.ingredients.map((ri) => ({
                ingredientId: ri.ingredientId,
                name: ri.ingredient.name,
                stockUnit: ri.ingredient.unit,
                unit: ri.unit,
                qty: ri.qty,
                avgCostCents: ri.ingredient.avgCostCents,
                conversions: ri.ingredient.conversions.map((c) => ({ fromUnit: c.fromUnit, toUnit: c.toUnit, factor: c.factor })),
              }))}
              catalog={ings.map((i) => ({ id: i.id, name: i.name, unit: i.unit, avgCostCents: i.avgCostCents, conversions: i.conversions }))}
            />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className="num">{value}</span>
    </div>
  );
}

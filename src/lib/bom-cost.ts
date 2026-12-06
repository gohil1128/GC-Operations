import { convertUnits } from "@/lib/units";

/*
  What one recipe line costs, in cents — not rounded.

  The ingredient is priced per its stock unit, so the recipe quantity is
  converted into that unit first: by the standard tables (g ↔ kg, ml ↔ L, cups
  ↔ ml…), or else by the ingredient's own conversions (1 bag = 500 g).

  It used to fall back to multiplying the raw number when the units did not
  convert, so "250 ml" of something stocked by the bag at $6 cost 250 × $6 =
  $1,500, and that went straight into the item's margin. A line that cannot
  be converted is now unpriced instead, and the recipe says it is not fully
  costed rather than reporting a made-up number.

  Rounding happens once, on the total: rounding every line (and then every
  per-unit cost) drifted — a 50-cup batch at $12.30 is 24.6¢ a cup, and
  rounding that to 25¢ overstated 10,000 cups by $40.
*/
export type Conversion = { fromUnit: string; toUnit: string; factor: number };

export function lineCost(line: {
  qty: number;
  unit: string;
  ingredient: { unit: string; avgCostCents: number; conversions?: Conversion[] };
}): { cents: number; priced: boolean } {
  const { qty, unit, ingredient } = line;
  let inStock = convertUnits(qty, unit, ingredient.unit);
  if (inStock === null) {
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const fwd = ingredient.conversions?.find((c) => same(c.fromUnit, unit) && same(c.toUnit, ingredient.unit) && c.factor > 0);
    const back = ingredient.conversions?.find((c) => same(c.toUnit, unit) && same(c.fromUnit, ingredient.unit) && c.factor > 0);
    if (fwd) inStock = qty * fwd.factor;
    else if (back) inStock = qty / back.factor;
  }
  if (inStock === null) return { cents: 0, priced: false };
  return { cents: inStock * ingredient.avgCostCents, priced: true };
}

export function batchCost(lines: Parameters<typeof lineCost>[0][]): { cents: number; unpricedLines: number } {
  let cents = 0;
  let unpricedLines = 0;
  for (const l of lines) {
    const c = lineCost(l);
    cents += c.cents;
    if (!c.priced) unpricedLines++;
  }
  return { cents, unpricedLines };
}

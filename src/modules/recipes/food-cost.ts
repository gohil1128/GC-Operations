/*
  What one of a recipe costs to make, and what share of its price that is.

  The percentage is null whenever it would not mean anything — nothing in the
  recipe yet, an ingredient whose unit cannot be priced, no menu price — with
  the reason. All of those used to come out as a low, green number: a recipe
  missing its milk looked like the best margin on the menu.
*/
export type FoodCost = { unitCents: number; pct: number | null; why: string | null; tone: "success" | "warning" | "danger" | "muted" };

export function foodCost(r: { plateCostCents: number; yieldQty: number; menuPriceCents: number; unpricedLines: number; ingredients: unknown[] }): FoodCost {
  const unitCents = r.plateCostCents / (r.yieldQty > 0 ? r.yieldQty : 1);
  const why = r.ingredients.length === 0 ? "No ingredients" : r.unpricedLines > 0 ? "Not fully costed" : r.menuPriceCents <= 0 ? "No price" : null;
  if (why) return { unitCents, pct: null, why, tone: "muted" };
  const pct = (unitCents / r.menuPriceCents) * 100;
  return { unitCents, pct, why: null, tone: pct > 35 ? "danger" : pct > 30 ? "warning" : "success" };
}

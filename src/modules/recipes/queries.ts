import { prisma } from "@/lib/prisma";
import { batchCost } from "@/lib/bom-cost";

export async function listRecipes(businessId: string) {
  const recipes = await prisma.recipe.findMany({
    where: { businessId },
    include: { ingredients: { include: { ingredient: { include: { conversions: true } } } } },
    orderBy: { name: "asc" },
  });
  return recipes.map((r) => ({
    ...r,
    plateCostCents: Math.round(batchCost(r.ingredients).cents),
    unpricedLines: batchCost(r.ingredients).unpricedLines,
  }));
}

export async function getRecipe(businessId: string, id: string) {
  const r = await prisma.recipe.findFirst({
    where: { id, businessId },
    include: { ingredients: { include: { ingredient: { include: { conversions: true } } }, orderBy: { id: "asc" } } },
  });
  if (!r) return null;
  const b = batchCost(r.ingredients);
  return { ...r, plateCostCents: Math.round(b.cents), unpricedLines: b.unpricedLines };
}

export async function listIngredientsForPicker(businessId: string) {
  return prisma.ingredient.findMany({
    where: { businessId },
    select: { id: true, name: true, unit: true, avgCostCents: true, conversions: { select: { fromUnit: true, toUnit: true, factor: true } } },
    orderBy: { name: "asc" },
  });
}

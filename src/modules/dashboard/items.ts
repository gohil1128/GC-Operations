import { prisma } from "@/lib/prisma";
import { normalizeCategory } from "@/modules/items/categories";
import { itemCategories } from "@/modules/items/item-category";

export async function getTopItems(params: {
  locationId: string;
  from: Date;
  to: Date;
  eventId?: string | null;
  limit?: number;
}) {
  const where = {
    locationId: params.locationId,
    businessDate: { gte: params.from, lte: params.to },
    ...(params.eventId ? { eventId: params.eventId } : {}),
  };
  const [groups, categories] = await Promise.all([
    prisma.salesItem.groupBy({ by: ["itemName"], where, _sum: { qty: true, netSalesCents: true, txCount: true } }),
    itemCategories(params.locationId),
  ]);
  const rows = groups.map((g) => ({
    itemName: g.itemName, category: categories.get(g.itemName) ?? null,
    qty: g._sum.qty ?? 0, netSalesCents: g._sum.netSalesCents ?? 0, txCount: g._sum.txCount ?? 0,
  }));

  const items = [...rows].sort((a, b) => b.netSalesCents - a.netSalesCents);
  const totalCents = items.reduce((a, i) => a + i.netSalesCents, 0);
  const totalQty = items.reduce((a, i) => a + i.qty, 0);

  // Roll up by normalized category (Hot Chai / Cold Chais / Food / Tips / Other)
  const catMap = new Map<string, { category: string; netSalesCents: number; qty: number }>();
  for (const i of items) {
    const cat = normalizeCategory(i.category, i.itemName);
    const ex = catMap.get(cat);
    if (ex) {
      ex.netSalesCents += i.netSalesCents;
      ex.qty += i.qty;
    } else {
      catMap.set(cat, { category: cat, netSalesCents: i.netSalesCents, qty: i.qty });
    }
  }
  const byCategory = [...catMap.values()]
    .map((c) => ({ ...c, sharePct: totalCents > 0 ? (c.netSalesCents / totalCents) * 100 : 0 }))
    .sort((a, b) => b.netSalesCents - a.netSalesCents);

  return {
    items: items.slice(0, params.limit ?? 12).map((i) => ({
      ...i,
      category: normalizeCategory(i.category, i.itemName),
      sharePct: totalCents > 0 ? (i.netSalesCents / totalCents) * 100 : 0,
    })),
    byCategory,
    totalCents,
    totalQty,
    count: items.length,
  };
}

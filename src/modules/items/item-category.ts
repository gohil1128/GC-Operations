import { prisma } from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";

/*
  The category of every item sold at a location: the one on its newest row that
  has one.

  Rows are per day, so an item picks up a mix (a category set by hand on old
  days, Square's own on the day after). Each screen used to take whichever row
  the database happened to return first, so an item could sit under Food on
  Home and Snacks on Sales, and swap on the next load.
*/
export async function itemCategories(locationId: string, db: PrismaClient | Prisma.TransactionClient = prisma): Promise<Map<string, string>> {
  const rows = await db.salesItem.findMany({
    where: { locationId, category: { not: null } },
    distinct: ["itemName"],
    orderBy: [{ itemName: "asc" }, { businessDate: "desc" }],
    select: { itemName: true, category: true },
  });
  return new Map(rows.map((r) => [r.itemName, r.category!]));
}

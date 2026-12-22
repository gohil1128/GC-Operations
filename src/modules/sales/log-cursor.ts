import type { Prisma, PrismaClient } from "@prisma/client";
import { isoFromBusinessDay } from "@/lib/date";

/**
 * A sales day has just been added behind where the sales log had reached: move
 * the log's marker past it, so the next Square sync goes back for its times.
 * Without this the day would never get them, and nothing would say so.
 */
export async function reopenSaleLog(db: PrismaClient | Prisma.TransactionClient, locationId: string, day: Date) {
  const next = isoFromBusinessDay(new Date(day.getTime() + 86_400_000));
  await db.squareConnection.updateMany({ where: { locationId, saleLogFromDay: { lt: next } }, data: { saleLogFromDay: next } });
}

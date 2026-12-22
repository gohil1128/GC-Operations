import { cache } from "react";
import { prisma } from "@/lib/prisma";

/** The timezone a location trades in: its business's. Read once per request. */
export const locationTimezone = cache(async (locationId: string): Promise<string> => {
  const l = await prisma.location.findUnique({ where: { id: locationId }, select: { business: { select: { timezone: true } } } });
  return l?.business.timezone ?? "UTC";
});

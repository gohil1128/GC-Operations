import { prisma } from "@/lib/prisma";

export type CapitalAssetRow = Awaited<ReturnType<typeof listCapitalAssets>>[number];

export async function listCapitalAssets(locationId: string) {
  return prisma.capitalAsset.findMany({
    where: { locationId },
    include: {
      event: { select: { id: true, name: true, color: true } },
      createdBy: { select: { name: true } },
    },
    orderBy: { purchaseDate: "desc" },
  });
}

// Straight-line depreciation for a single asset between `from` and `to`.
// If usefulLifeMonths is null, treated as a non-depreciating asset (0).
export function depreciationForPeriod(
  asset: {
    purchaseDate: Date;
    purchasePriceCents: number;
    salvageValueCents: number;
    usefulLifeMonths: number | null;
    status: string;
  },
  from: Date,
  to: Date,
): number {
  if (!asset.usefulLifeMonths || asset.usefulLifeMonths <= 0) return 0;
  if (asset.status !== "IN_SERVICE") return 0;
  const depreciable = asset.purchasePriceCents - asset.salvageValueCents;
  if (depreciable <= 0) return 0;
  const perMonth = depreciable / asset.usefulLifeMonths;

  // Service window: max(purchaseDate, from) → min(purchaseEnd, to)
  const serviceStart = asset.purchaseDate;
  const serviceEnd = new Date(serviceStart);
  serviceEnd.setUTCMonth(serviceEnd.getUTCMonth() + asset.usefulLifeMonths);

  const windowStart = serviceStart > from ? serviceStart : from;
  const windowEnd = serviceEnd < to ? serviceEnd : to;
  if (windowEnd <= windowStart) return 0;

  /*
    Calendar months, not elapsed milliseconds over an average month: dividing
    by 30.4375 days charged a 31-day month more than February, and a 12-month
    asset only ever reached 365/30.4375 = 11.99 months, so its book value
    stopped at $0.82 instead of its salvage value. Measured from the purchase
    date in whole months plus the fraction of the month in progress, the full
    life comes to exactly the depreciable amount.
  */
  const months = monthsSince(serviceStart, windowEnd) - monthsSince(serviceStart, windowStart);
  return Math.round(Math.min(depreciable, perMonth * months));
}

/** Months from `start` to `t`: whole calendar months, plus the elapsed share of the one in progress. */
export function monthsSince(start: Date, t: Date): number {
  if (t <= start) return 0;
  let whole = (t.getUTCFullYear() - start.getUTCFullYear()) * 12 + (t.getUTCMonth() - start.getUTCMonth());
  const anchor = (n: number) => {
    const d = new Date(start);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + n);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d;
  };
  if (anchor(whole) > t) whole -= 1;
  const a = anchor(whole);
  const b = anchor(whole + 1);
  return whole + (t.getTime() - a.getTime()) / (b.getTime() - a.getTime());
}

// Aggregate capital position for the dashboard:
//   - totalInvested: sum of every IN_SERVICE asset's purchase price
//   - depreciationCents: depreciation for the given window
//   - netBookValueCents: invested − cumulative depreciation through `to`
//   - count
export async function getCapitalSummary(params: {
  locationId: string;
  from: Date;
  to: Date;
  eventId?: string | null;
}) {
  const where: any = { locationId: params.locationId };
  if (params.eventId) where.eventId = params.eventId;
  const assets = await prisma.capitalAsset.findMany({ where });
  const inService = assets.filter((a) => a.status === "IN_SERVICE");

  let totalInvested = 0;
  let depreciation = 0;
  let netBookValue = 0;
  for (const a of inService) {
    totalInvested += a.purchasePriceCents;
    depreciation += depreciationForPeriod(a, params.from, params.to);
    const cumulativeDep = depreciationForPeriod(a, a.purchaseDate, params.to);
    const nbv = Math.max(a.salvageValueCents, a.purchasePriceCents - cumulativeDep);
    netBookValue += nbv;
  }

  return {
    count: inService.length,
    totalInvestedCents: totalInvested,
    depreciationCents: depreciation,
    netBookValueCents: netBookValue,
  };
}

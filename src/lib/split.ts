/*
  Splitting an amount of cents into n shares that add back up to it.

  Rounding each share on its own does not: $100.00 over three events is
  3 × $33.33 = $99.99, and over seven 7 × $14.29 = $100.03, so the event
  columns never summed to the overall. Here the leftover cents go one each to
  the first shares, so the shares always total the amount exactly and differ
  from each other by at most one cent.
*/
export function shareOf(totalCents: number, parts: number, index: number): number {
  const n = Math.max(1, Math.floor(parts));
  const sign = totalCents < 0 ? -1 : 1;
  const abs = Math.abs(Math.round(totalCents));
  const base = Math.floor(abs / n);
  const extra = index < abs - base * n ? 1 : 0;
  return sign * (base + extra);
}

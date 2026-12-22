// Weighted-average costing helpers.
// Future FIFO can layer in here using the existing InventoryMovement ledger.

// Fractions of a cent are kept: an average of 1¢ and 2¢ a gram is 1.5¢, not 2¢.
const round4 = (n: number) => Math.round(n * 1e8) / 1e8;

export function newAvgCostCents(args: {
  currentOnHand: number;
  currentAvgCostCents: number;
  receivedQty: number;
  receivedUnitCostCents: number;
}): number {
  const { currentOnHand, currentAvgCostCents, receivedQty, receivedUnitCostCents } = args;
  if (currentOnHand <= 0) return receivedUnitCostCents;
  const total = currentOnHand * currentAvgCostCents + receivedQty * receivedUnitCostCents;
  const qty = currentOnHand + receivedQty;
  if (qty <= 0) return receivedUnitCostCents;
  return round4(total / qty);
}

/*
  Undo a receipt's effect on the weighted average.

  Removing a mistyped invoice line used to take the quantity back off the
  shelf but leave the average where the mistake put it: 10 on hand at $1.00,
  a line of 10 typed at $500.00 makes the average $250.50, and removing the
  line left it at $250.50 with the original 10 still there. This backs the
  line's value out: (onHand × avg − qty × unitCost) / (onHand − qty). When
  that leaves nothing on hand, the average goes back to what it was before the
  receipt. When the stock has since been used so the value would go negative,
  it is left alone rather than guessed.
*/
export function avgCostAfterReversal(args: {
  currentOnHand: number;
  currentAvgCostCents: number;
  removedQty: number;
  removedUnitCostCents: number;
  /** The average before the receipt being undone, when that was recorded. */
  previousAvgCostCents?: number | null;
}): number {
  const { currentOnHand, currentAvgCostCents, removedQty, removedUnitCostCents } = args;
  const remaining = currentOnHand - removedQty;
  if (remaining <= 0) return args.previousAvgCostCents ?? currentAvgCostCents;
  const value = currentOnHand * currentAvgCostCents - removedQty * removedUnitCostCents;
  if (value <= 0) return currentAvgCostCents;
  return round4(value / remaining);
}

export function reorderSuggestion(args: {
  onHand: number;
  parLevel: number;
  reorderPoint: number;
  reorderQty: number;
}): number {
  const { onHand, parLevel, reorderPoint, reorderQty } = args;
  if (onHand > reorderPoint) return 0;
  // top up to par, fallback to reorderQty if par smaller than reorder qty
  const toPar = Math.max(parLevel - onHand, 0);
  return Math.max(toPar, reorderQty);
}

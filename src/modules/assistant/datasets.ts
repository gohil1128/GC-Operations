import { EXPORTS, findExport } from "@/modules/exports/registry";
import { shape, type Query, type Sums, type Table } from "./shape";
export { renderReport, type ReportFile, type ReportSection } from "./shape";
import type { Scope } from "@/lib/scope";

/*
  The assistant's window onto every piece of data in the app.

  It reads through the same export registry the CSV downloads use, so the
  numbers it quotes are the numbers the app shows, the section PIN applies the
  same way, and a new download is automatically something it can answer about.
  On top of that it can filter by date, event and text, group and total, and
  bundle the result into a report file for the person to download.
*/

export const DATASET_KEYS = EXPORTS.map((e) => e.key) as [string, ...string[]];

// Labels only: every word here is sent with every request, and the free model
// services count tokens per minute.
export const DATASET_GUIDE = EXPORTS.map((e) => `${e.key}=${e.label}`).join("; ")
  + ". Premix bags: sales-items, search \"premix\".";

/*
  What adds up in each dataset. Declared, not guessed from the column's name or
  its contents: guessing summed invoice numbers, counted a purchase order's
  total once per line, doubled the P&L with its own Overall row, and left the
  price of equipment out for being called a price.
*/
const SUMS: Record<string, readonly string[]> = {
  sales: ["netSales", "tax", "tips", "transactions"],
  // An order with three items is one transaction on each: not added.
  "sales-items": ["qty", "netSales", "tax"],
  "sales-log": ["qty", "netSales", "tax"],
  weekly: ["netSales"],
  pnl: ["transactions", "netSales", "costOfGoods", "grossProfit", "labor", "operatingExpenses", "eventFees", "profit", "tips"],
  invoices: ["itemCount", "subtotal", "gst", "pst", "shipping", "rebate", "total"],
  "invoice-items": ["lineTotal"],
  "purchase-orders": ["lineTotal"],
  spend: ["orders", "spend"],
  capital: ["purchasePrice", "monthlyDepreciation", "depreciationToDate", "netBookValue"],
  expenses: ["amount"],
  cash: ["cash", "card", "closing", "deposit", "paidIn", "paidOut", "expected", "overShort"],
  payouts: ["amount"],
  ingredients: ["onHandValue"],
  "inventory-counts": ["varianceCost"],
  variance: ["varianceCost"],
  labor: ["scheduledHours", "actualHours", "cost"],
  events: ["fee"],
};

function sumsFor(q: Query): Sums {
  // One event's ledger mixes money in and money out, and lists the same sales by
  // day and by item: it only adds up section by section.
  if (q.dataset === "event-summary") return { columns: q.group_by === "section" ? ["quantity", "amount"] : [] };
  // Amounts of one ingredient or one currency add up; a mix of them does not.
  const extra = q.dataset === "invoice-items" && q.group_by === "ingredient" ? ["qty"] : q.dataset === "vendors" && q.group_by === "currency" ? ["monthlyFee"] : [];
  return { columns: [...(SUMS[q.dataset] ?? []), ...extra], isTotal: q.dataset === "pnl" ? (r) => r.column === "Overall" : undefined };
}

/** Read a dataset as this person, honouring the same locks as the download. */
export async function readDataset(scope: Scope, q: Query): Promise<Table> {
  const def = findExport(q.dataset);
  if (!def) throw new Error(`Unknown dataset "${q.dataset}".`);
  // Loaded here, not at the top: it is a server-action module that pulls in sign-in.
  const { isSectionLocked } = await import("@/modules/section-lock/actions");
  if (def.section && (await isSectionLocked(scope.userId, def.section))) {
    throw new Error(`That data is behind the section PIN. Ask the person to unlock it in the app first.`);
  }
  // "all" so nothing narrows silently to whatever event the header has picked.
  const sp = new URLSearchParams({ event: "all" });
  if (q.dataset === "event-summary") {
    if (!q.event) throw new Error("event-summary needs the event's id in `event` (from list_events).");
    sp.set("event", q.event);
  }
  const { columns, rows } = await def.build({ scope, sp });
  return shape(columns, rows, q.dataset === "event-summary" ? { ...q, event: undefined } : q, sumsFor(q));
}


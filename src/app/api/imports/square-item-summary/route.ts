import { NextResponse } from "next/server";
import { scopeFor } from "@/lib/scope";
import { prisma } from "@/lib/prisma";
import { parseCsv } from "@/lib/csv";
import { businessDayFromIso } from "@/lib/date";
import { toCents } from "@/lib/money";
import { writeAudit } from "@/lib/audit";
import { applySquareToClose } from "@/modules/cash/square-close";
import { itemCategories } from "@/modules/items/item-category";
import { reopenSaleLog } from "@/modules/sales/log-cursor";
import { isPremixPrice, knownPremixNames, PREMIX_CATEGORY, premixItemName } from "@/modules/square/premix";

// Importer for Square's "Item Sales Summary" CSV
// (Reports → Items → Item Sales → Export).
//
// Schema: Item Name, Item Variation, SKU, Category, Items Sold, Gross Sales,
// Items Refunded, Refunds, Discounts & Comps, Net Sales, Tax, Unit,
// Units Sold, Units Refunded, GTIN
//
// Each row is an item AGGREGATE over the report's date range — there is no
// Date column in the file itself. So the operator picks the business date for
// the upload, and we treat every row as belonging to that one date.

export const maxDuration = 60;

function findCol(row: Record<string, string>, candidates: string[]): string | null {
  const keys = Object.keys(row);
  for (const c of candidates) {
    const target = c.toLowerCase().replace(/[\s_-]/g, "");
    const found = keys.find((k) => k.toLowerCase().replace(/[\s_-]/g, "") === target);
    if (found) return found;
  }
  return null;
}

function parseMoney(raw: string | undefined): number {
  if (!raw) return 0;
  let s = String(raw).trim();
  const negative = /^\(.*\)$/.test(s) || s.startsWith("-");
  s = s.replace(/[()\s$£€,]/g, "").replace(/^-/, "");
  const n = parseFloat(s);
  if (!isFinite(n)) return 0;
  return negative ? -n : n;
}

function parseQty(raw: string | undefined): number {
  if (!raw) return 0;
  const n = parseFloat(String(raw).replace(/[,\s]/g, ""));
  return isFinite(n) ? n : 0;
}

export async function POST(req: Request) {
  const scope = await scopeFor("settings");
  if (!scope) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Missing CSV file" }, { status: 400 });
  }

  const dateRaw = String(form.get("businessDate") ?? "").trim();
  if (!dateRaw) {
    return NextResponse.json({ error: "Pick the business date for this report" }, { status: 400 });
  }
  const isoDate = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateRaw);
  if (!isoDate) {
    return NextResponse.json({ error: `Bad date "${dateRaw}". Use YYYY-MM-DD.` }, { status: 400 });
  }
  const businessDate = businessDayFromIso(`${isoDate[1]}-${isoDate[2]}-${isoDate[3]}`);

  const eventIdRaw = String(form.get("eventId") ?? "");
  const eventId = eventIdRaw && eventIdRaw !== "none" ? eventIdRaw : null;
  if (eventId) {
    const exists = await prisma.event.findFirst({
      where: { id: eventId, businessId: scope.businessId },
    });
    if (!exists) return NextResponse.json({ error: "Selected event not found" }, { status: 400 });
  }

  const text = await file.text();
  const rows = parseCsv(text).filter((r) => Object.values(r).some((v) => String(v ?? "").trim() !== ""));
  if (rows.length === 0) {
    return NextResponse.json({ error: "CSV looked empty" }, { status: 400 });
  }

  const sample = rows[0] as Record<string, string>;
  const itemCol = findCol(sample, ["Item Name", "Item", "Product"]);
  const categoryCol = findCol(sample, ["Category", "Item Category"]);
  const qtyCol = findCol(sample, ["Items Sold", "Units Sold", "Quantity", "Qty", "Count"]);
  const netCol = findCol(sample, ["Net Sales", "Net", "Net Amount"]);
  const grossCol = findCol(sample, ["Gross Sales", "Gross", "Total"]);
  const taxCol = findCol(sample, ["Tax", "Sales Tax", "Taxes"]);
  const refundQtyCol = findCol(sample, ["Items Refunded", "Units Refunded"]);
  const refundsCol = findCol(sample, ["Refunds", "Refund Amount"]);

  if (!itemCol) {
    return NextResponse.json({
      error: "Could not find an Item Name column. This importer expects Square's Item Sales Summary report.",
      detectedColumns: Object.keys(sample),
    }, { status: 400 });
  }
  if (!netCol && !grossCol) {
    return NextResponse.json({
      error: "Could not find a Net Sales or Gross Sales column.",
      detectedColumns: Object.keys(sample),
    }, { status: 400 });
  }

  let itemCreated = 0;
  let itemUpdated = 0;
  let dayNetCents = 0;
  let dayTaxCents = 0;
  let totalQty = 0;
  const errors: { row: number; reason: string }[] = [];

  // No event chosen on the form means "leave it as it is", not "remove it".
  const dayBefore = await prisma.dailySales.findUnique({
    where: { locationId_businessDate: { locationId: scope.locationId, businessDate } },
    select: { eventId: true },
  });
  const keptEventId = eventId ?? dayBefore?.eventId ?? null;

  /*
    One row per item, added up. The file has a line for each variation (Small,
    Large) under the same name; written one at a time they overwrote each other
    and only the last size's sales survived.
  */
  const premixNames = knownPremixNames(
    (await prisma.salesItem.findMany({
      where: { locationId: scope.locationId, itemName: { startsWith: "Premix · " } }, distinct: ["itemName"], select: { itemName: true },
    })).map((r) => r.itemName),
  );
  const byItem = new Map<string, { category: string | null; qty: number; netSalesCents: number; taxCents: number }>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] as Record<string, string>;
    const rawName = String(r[itemCol] ?? "").replace(/\s+/g, " ").trim();
    if (!rawName) {
      errors.push({ row: i + 2, reason: "Missing item name" });
      continue;
    }
    const category = categoryCol ? String(r[categoryCol] ?? "").trim() || null : null;
    // A totals line at the foot of the file is not something that was sold.
    if (/^(grand )?totals?$/i.test(rawName) && !category) continue;
    const sold = qtyCol ? parseQty(r[qtyCol]) : 0;
    // Units go down with a refund, as the money and the live sync do.
    const qty = sold - (refundQtyCol ? Math.abs(parseQty(r[refundQtyCol])) : 0);
    const net = netCol ? parseMoney(r[netCol]) : parseMoney(r[grossCol!]);
    const tax = taxCol ? parseMoney(r[taxCol]) : 0;
    const refunds = refundsCol ? parseMoney(r[refundsCol]) : 0;
    // Square's Net Sales is already net of refunds, so it is taken as it stands.
    // Refunds only come off when all the file gives is Gross Sales, and by
    // size, since Square writes them as 20.00, -20.00 or (20.00) by report.
    const netCents = toCents(netCol ? net : net - Math.abs(refunds));
    const taxCents = toCents(tax);
    // Premix bags are filed apart from cups, by the same rule as the sync.
    const unitCents = sold > 0 ? Math.round(toCents(grossCol ? parseMoney(r[grossCol]) : net) / sold) : 0;
    const itemName = isPremixPrice(unitCents) || premixNames.has(rawName) ? premixItemName(rawName, unitCents) : rawName;

    dayNetCents += netCents;
    dayTaxCents += taxCents;
    totalQty += qty;
    const e = byItem.get(itemName) ?? { category: null, qty: 0, netSalesCents: 0, taxCents: 0 };
    e.category ??= itemName.startsWith("Premix · ") ? PREMIX_CATEGORY : category && category !== "Uncategorized" ? category : null;
    e.qty += qty;
    e.netSalesCents += netCents;
    e.taxCents += taxCents;
    byItem.set(itemName, e);
  }

  let dayCreated = 0;
  let dayUpdated = 0;
  const own = await itemCategories(scope.locationId);
  // The day and its items together: a file replaces the day it covers, so rows
  // it does not have go, or they would be counted on top of the new ones.
  await prisma.$transaction(async (tx) => {
    const before = new Map((await tx.salesItem.findMany({ where: { locationId: scope.locationId, businessDate } })).map((r) => [r.itemName, r]));
    await tx.salesItem.deleteMany({ where: { locationId: scope.locationId, businessDate, itemName: { notIn: [...byItem.keys()] } } });
    for (const [itemName, e] of byItem) {
      const prior = before.get(itemName);
      const data = { ...e, category: prior?.category ?? own.get(itemName) ?? e.category, eventId: keptEventId };
      // The file has no transaction counts: keep any the live sync already had.
      if (prior) { await tx.salesItem.update({ where: { id: prior.id }, data }); itemUpdated++; }
      else { await tx.salesItem.create({ data: { ...data, locationId: scope.locationId, businessDate, itemName, txCount: 0 } }); itemCreated++; }
    }
    const day = { netSalesCents: dayNetCents, taxCents: dayTaxCents, eventId: keptEventId, source: "POS" as const };
    const existingDay = await tx.dailySales.findUnique({ where: { locationId_businessDate: { locationId: scope.locationId, businessDate } } });
    if (existingDay) { await tx.dailySales.update({ where: { id: existingDay.id }, data: day }); dayUpdated = 1; }
    else {
      await tx.dailySales.create({ data: { ...day, locationId: scope.locationId, businessDate, guestCount: 0 } });
      await reopenSaleLog(tx, scope.locationId, businessDate);
      dayCreated = 1;
    }
    // The drawer is reconciled against the day's sales, which just changed.
    await applySquareToClose(tx, { locationId: scope.locationId, businessDate, netCents: dayNetCents, cardCents: null });
  }, { timeout: 30_000 });

  await writeAudit({
    businessId: scope.businessId,
    userId: scope.userId,
    action: "square.item_summary.import",
    entityType: "SalesItem",
    diff: {
      businessDate: businessDate.toISOString(),
      dayCreated, dayUpdated,
      itemCreated, itemUpdated,
      errorCount: errors.length,
      eventId,
    },
  });

  return NextResponse.json({
    ok: true,
    businessDate: businessDate.toISOString().slice(0, 10),
    day: { created: dayCreated, updated: dayUpdated, netCents: dayNetCents, taxCents: dayTaxCents },
    items: { created: itemCreated, updated: itemUpdated, total: itemCreated + itemUpdated },
    totalQty,
    detected: { itemCol, categoryCol, qtyCol, netCol, grossCol, taxCol, refundsCol },
    errors,
  });
}

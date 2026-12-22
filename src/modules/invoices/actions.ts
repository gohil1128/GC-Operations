"use server";
import type { Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { getScope } from "@/lib/scope";
import { writeAudit } from "@/lib/audit";
import { lineTotalCents as lineTotal, toCents, toUnitCents } from "@/lib/money";
import { validateImageDataUrl } from "./attachments";
import { avgCostAfterReversal, newAvgCostCents } from "@/modules/inventory/costing";
import { createInvoiceSchema, updateInvoiceTotalsSchema, addInvoiceItemSchema } from "./schemas";
import { impossibleInvoiceReason } from "./checks";
import { requireCan } from "@/lib/auth";
import { ownedId, requiredOwnedId, assertAllOwned } from "@/lib/ownership";

async function recomputeInvoiceTotals(tx: any, invoiceId: string) {
  const items = await tx.invoiceItem.findMany({ where: { invoiceId } });
  const inv = await tx.invoice.findUnique({ where: { id: invoiceId } });
  if (!inv) return;
  // Line items take over the subtotal when present; without any, the amount
  // that was typed stands (or stands again, once the last line is removed).
  const subtotal = items.length > 0
    ? items.reduce((a: number, it: any) => a + it.lineTotalCents, 0)
    : inv.manualSubtotalCents ?? inv.subtotalCents;
  const total = subtotal + inv.gstCents + inv.pstCents + inv.shippingCents - inv.rebateCents;
  await tx.invoice.update({
    where: { id: invoiceId },
    data: { subtotalCents: subtotal, totalCents: total },
  });
}

// Data-URL guard for invoice attachments: an image (client compresses first)
// or a PDF, capped so a giant file can't blow up the row size.

export async function createInvoiceAction(formData: FormData) {
  await requireCan("purchasing");
  const scope = await getScope();
  const parsed = createInvoiceSchema.parse({
    supplierId: formData.get("supplierId"),
    invoiceNumber: formData.get("invoiceNumber"),
    invoiceDate: formData.get("invoiceDate"),
    dateReceived: formData.get("dateReceived"),
    internalMemo: formData.get("internalMemo"),
    poId: formData.get("poId") || null,
    eventId: formData.get("eventId") || null,
    category: formData.get("category") || null,
    subtotalDollars: formData.get("subtotalDollars") || 0,
    gstDollars: formData.get("gstDollars") || 0,
    pstDollars: formData.get("pstDollars") || 0,
    imageDataUrl: formData.get("imageDataUrl") || null,
  });
  const appliesToAllEvents = parsed.eventId === "all";
  const eventId = parsed.eventId && parsed.eventId !== "none" && !appliesToAllEvents ? parsed.eventId : null;
  if (eventId) {
    const ev = await prisma.event.findFirst({ where: { id: eventId, businessId: scope.businessId } });
    if (!ev) throw new Error("Selected event not found");
  }
  const imageDataUrl = validateImageDataUrl(parsed.imageDataUrl);

  // The supplier is written straight onto the invoice; an unowned id files this
  // business's bill against another one's supplier record.
  const supplierId = await requiredOwnedId("supplier", scope.businessId, parsed.supplierId);
  // Only this supplier's own order can be billed on this invoice.
  const po = parsed.poId
    ? await prisma.purchaseOrder.findFirst({ where: { id: parsed.poId, locationId: scope.locationId, supplierId }, include: { items: true } })
    : null;
  if (parsed.poId && !po) throw new Error("That purchase order belongs to another supplier. Pick it again.");
  const subtotalCents = toCents(parsed.subtotalDollars);
  const gstCents = toCents(parsed.gstDollars);
  const pstCents = toCents(parsed.pstDollars);
  // Auto-generate a short internal reference when none is typed — keeps the
  // supplier+number uniqueness happy without asking the operator for one.
  const invoiceNumber =
    (parsed.invoiceNumber ?? "").trim() || `INV-${Date.now().toString(36).toUpperCase()}`;

  const invoice = await prisma.$transaction(async (tx) => {
    const inv = await tx.invoice.create({
      data: {
        locationId: scope.locationId,
        supplierId,
        poId: po?.id ?? null,
        eventId,
        appliesToAllEvents,
        category: parsed.category?.trim() || null,
        invoiceNumber,
        invoiceDate: new Date(parsed.invoiceDate),
        dateReceived: new Date(parsed.dateReceived),
        internalMemo: parsed.internalMemo || null,
        imageDataUrl,
        subtotalCents,
        manualSubtotalCents: subtotalCents,
        gstCents,
        pstCents,
        totalCents: subtotalCents + gstCents + pstCents,
        createdById: scope.userId,
      },
    });

    // Clone PO items if creating from PO
    if (po) {
      for (const it of po.items) {
        await tx.invoiceItem.create({
          data: {
            invoiceId: inv.id,
            ingredientId: it.ingredientId,
            qty: it.qtyOrdered,
            unit: it.unit,
            unitCostCents: it.unitCostCents,
            lineTotalCents: it.lineTotalCents,
          },
        });
      }
      await recomputeInvoiceTotals(tx, inv.id);
    }
    return inv;
  });

  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: "invoice.create", entityType: "Invoice", entityId: invoice.id,
    diff: { number: invoice.invoiceNumber },
  });
  revalidatePath("/purchasing/invoices");
  redirect(`/purchasing/invoices/${invoice.id}`);
}

/*
  Returns its refusal rather than throwing it: production redacts the message
  on a thrown Server Action and the operator gets a digest, which is no use
  when the whole point is to say which figure is wrong.
*/
export async function updateInvoiceAction(
  id: string,
  formData: FormData,
): Promise<{ ok: true } | { error: string }> {
  await requireCan("purchasing");
  const scope = await getScope();
  const parsed = updateInvoiceTotalsSchema.parse({
    invoiceNumber: formData.get("invoiceNumber"),
    invoiceDate: formData.get("invoiceDate"),
    dateReceived: formData.get("dateReceived"),
    internalMemo: formData.get("internalMemo"),
    subtotalDollars: formData.get("subtotalDollars") || 0,
    gstDollars: formData.get("gstDollars"),
    pstDollars: formData.get("pstDollars"),
    shippingDollars: formData.get("shippingDollars"),
    rebateDollars: formData.get("rebateDollars"),
  });

  const inv = await prisma.invoice.findFirst({ where: { id, locationId: scope.locationId } });
  if (!inv) return { error: "That invoice is no longer there — reload the page." };
  if (inv.closedAt) return { error: "This invoice is closed. Reopen it before changing the figures." };

  /*
    Checked against the subtotal that will actually be stored. With line items
    the typed subtotal is ignored — recomputeInvoiceTotals replaces it with
    their sum — so validating the typed one would pass a bill that then saves
    as impossible.
  */
  const items = await prisma.invoiceItem.findMany({
    where: { invoiceId: id },
    select: { lineTotalCents: true },
  });
  const effectiveSubtotalCents = items.length > 0
    ? items.reduce((a, it) => a + it.lineTotalCents, 0)
    : toCents(parsed.subtotalDollars);
  const refusal = impossibleInvoiceReason({
    subtotalCents: effectiveSubtotalCents,
    gstCents: toCents(parsed.gstDollars),
    pstCents: toCents(parsed.pstDollars),
    shippingCents: toCents(parsed.shippingDollars),
    rebateCents: toCents(parsed.rebateDollars),
  });
  if (refusal) return { error: refusal };

  await prisma.$transaction(async (tx) => {
    await tx.invoice.update({
      where: { id },
      data: {
        invoiceNumber: (parsed.invoiceNumber ?? "").trim() || inv.invoiceNumber,
        invoiceDate: new Date(parsed.invoiceDate),
        dateReceived: new Date(parsed.dateReceived),
        internalMemo: parsed.internalMemo || null,
        // The event and the category are NOT written here. They save on their
        // own the moment they are picked, and this form does not send them —
        // writing them anyway wiped both off the invoice on every update.
        ...(items.length === 0 ? { subtotalCents: toCents(parsed.subtotalDollars), manualSubtotalCents: toCents(parsed.subtotalDollars) } : {}),
        gstCents: toCents(parsed.gstDollars),
        pstCents: toCents(parsed.pstDollars),
        shippingCents: toCents(parsed.shippingDollars),
        rebateCents: toCents(parsed.rebateDollars),
      },
    });
    await recomputeInvoiceTotals(tx, id);
  });

  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "invoice.update", entityType: "Invoice", entityId: id });
  revalidatePath("/purchasing/invoices");
  revalidatePath(`/purchasing/invoices/${id}`);
  return { ok: true };
}

export async function addInvoiceItemAction(invoiceId: string, payload: unknown) {
  await requireCan("purchasing");
  const scope = await getScope();
  const parsed = addInvoiceItemSchema.parse(payload);
  const inv = await prisma.invoice.findFirst({ where: { id: invoiceId, locationId: scope.locationId } });
  if (!inv) throw new Error("Not found");
  if (inv.closedAt) throw new Error("Invoice is closed");

  const ing = await prisma.ingredient.findFirst({ where: { id: parsed.ingredientId, businessId: scope.businessId } });
  if (!ing) throw new Error("Ingredient not found");

  const unitCostCents = toUnitCents(parsed.unitCostDollars);
  const lineTotalCents = lineTotal(parsed.qty, unitCostCents);

  await prisma.$transaction(async (tx) => {
    // The first line takes over from the typed amount: remember what it was.
    if (inv.manualSubtotalCents === null && (await tx.invoiceItem.count({ where: { invoiceId } })) === 0) {
      await tx.invoice.update({ where: { id: invoiceId }, data: { manualSubtotalCents: inv.subtotalCents } });
    }
    const line = await tx.invoiceItem.create({
      data: {
        invoiceId,
        ingredientId: ing.id,
        qty: parsed.qty,
        unit: ing.unit,
        unitCostCents,
        lineTotalCents,
      },
    });
    // Side-effect: invoice receipt → record purchase movement + update on-hand + weighted avg
    await tx.inventoryMovement.create({
      data: {
        locationId: scope.locationId,
        ingredientId: ing.id,
        type: "PURCHASE",
        qty: parsed.qty,
        unit: ing.unit,
        unitCostCents,
        sourceType: "INVOICE",
        sourceId: invoiceId,
        sourceItemId: line.id,
        prevAvgCostCents: ing.avgCostCents,
        prevLastCostCents: ing.lastCostCents,
      },
    });
    const newAvg = newAvgCostCents({
      currentOnHand: ing.onHand,
      currentAvgCostCents: ing.avgCostCents,
      receivedQty: parsed.qty,
      receivedUnitCostCents: unitCostCents,
    });
    await tx.ingredient.update({
      where: { id: ing.id },
      data: {
        onHand: { increment: parsed.qty },
        avgCostCents: newAvg,
        lastCostCents: unitCostCents,
      },
    });
    await recomputeInvoiceTotals(tx, invoiceId);
  });

  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "invoice.item.add", entityType: "Invoice", entityId: invoiceId, diff: { ingredient: ing.name, qty: parsed.qty } });
  revalidatePath(`/purchasing/invoices/${invoiceId}`);
  revalidatePath("/inventory");
}

/*
  Take back what one invoice line put on the shelf, and only that.

  A line only added stock if it was received through this invoice (a PURCHASE
  movement against it). Lines copied in from a purchase order were received
  through the PO, so deleting such an invoice used to subtract stock that it
  never added. The amount taken back is what this line actually received, and the
  costs go back with it: the weighted average is backed out, and the last cost
  returns to the purchase before this one. (Receipts from before lines were
  recorded on them are matched by invoice and ingredient, as they used to be.)
*/
async function reverseReceipt(
  tx: Prisma.TransactionClient,
  args: { locationId: string; invoiceId: string; item: { id: string; ingredientId: string; qty: number; unit: string; unitCostCents: number }; sourceType: string; note: string },
) {
  const { locationId, invoiceId, item } = args;
  const moves = await tx.inventoryMovement.findMany({
    where: { locationId, sourceId: invoiceId, ingredientId: item.ingredientId, sourceType: { in: ["INVOICE", "INVOICE_REVERSAL", "INVOICE_DELETE"] } },
    select: { id: true, qty: true, sourceItemId: true, prevAvgCostCents: true, prevLastCostCents: true, sourceType: true },
  });
  const own = moves.filter((m) => m.sourceItemId === item.id);
  const relevant = own.length ? own : moves.filter((m) => m.sourceItemId === null);
  const received = relevant.reduce((a, m) => a + m.qty, 0);
  const receipt = own.find((m) => m.sourceType === "INVOICE");
  const qty = Math.min(item.qty, Math.max(0, received));
  if (qty <= 0) return;
  const ing = await tx.ingredient.findUniqueOrThrow({ where: { id: item.ingredientId }, select: { onHand: true, avgCostCents: true } });
  // Only the newest purchase set the last cost, so only undoing that one moves it.
  const newest = receipt && (await tx.inventoryMovement.findFirst({
    where: { ingredientId: item.ingredientId, type: "PURCHASE" }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { id: true },
  }));
  const restoreLast = receipt && newest?.id === receipt.id ? receipt.prevLastCostCents : null;
  await tx.inventoryMovement.create({
    data: {
      locationId, ingredientId: item.ingredientId, type: "ADJUSTMENT", qty: -qty, unit: item.unit,
      unitCostCents: item.unitCostCents, sourceType: args.sourceType, sourceId: invoiceId, sourceItemId: receipt ? item.id : null, note: args.note,
    },
  });
  await tx.ingredient.update({
    where: { id: item.ingredientId },
    data: {
      onHand: { decrement: qty },
      avgCostCents: avgCostAfterReversal({ currentOnHand: ing.onHand, currentAvgCostCents: ing.avgCostCents, removedQty: qty, removedUnitCostCents: item.unitCostCents, previousAvgCostCents: receipt?.prevAvgCostCents }),
      ...(restoreLast !== null && restoreLast !== undefined ? { lastCostCents: restoreLast } : {}),
    },
  });
}

export async function removeInvoiceItemAction(invoiceId: string, itemId: string): Promise<{ ok: true } | { error: string }> {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id: invoiceId, locationId: scope.locationId } });
  if (!inv) throw new Error("Not found");
  if (inv.closedAt) throw new Error("Invoice is closed");

  const item = await prisma.invoiceItem.findFirst({ where: { id: itemId, invoiceId }, include: { ingredient: true } });
  if (!item) throw new Error("Item not found");

  const rest = await prisma.invoiceItem.findMany({ where: { invoiceId, id: { not: itemId } }, select: { lineTotalCents: true } });
  const refusal = impossibleInvoiceReason({
    ...inv,
    subtotalCents: rest.length ? rest.reduce((a, l) => a + l.lineTotalCents, 0) : inv.manualSubtotalCents ?? inv.subtotalCents,
  });
  if (refusal) return { error: refusal };

  await prisma.$transaction(async (tx) => {
    await reverseReceipt(tx, {
      locationId: scope.locationId, invoiceId, item,
      sourceType: "INVOICE_REVERSAL", note: `Reversal of invoice item ${itemId.slice(-6)}`,
    });
    await tx.invoiceItem.delete({ where: { id: itemId } });
    await recomputeInvoiceTotals(tx, invoiceId);
  });

  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "invoice.item.remove", entityType: "Invoice", entityId: invoiceId, diff: { ingredient: item.ingredient.name } });
  revalidatePath(`/purchasing/invoices/${invoiceId}`);
  revalidatePath("/inventory");
  return { ok: true };
}

// Lightweight event tag for an existing invoice — works even on closed
// invoices, since tagging doesn't change line items or totals.
export async function setInvoiceEventAction(id: string, eventIdRaw: string | null) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id, locationId: scope.locationId } });
  if (!inv) throw new Error("Not found");
  const appliesToAllEvents = eventIdRaw === "all";
  const eventId = eventIdRaw && eventIdRaw !== "none" && !appliesToAllEvents ? eventIdRaw : null;
  if (eventId) {
    const ev = await prisma.event.findFirst({ where: { id: eventId, businessId: scope.businessId } });
    if (!ev) throw new Error("Selected event not found");
  }
  await prisma.invoice.update({ where: { id }, data: { eventId, appliesToAllEvents } });
  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: "invoice.set_event", entityType: "Invoice", entityId: id,
    diff: { eventId },
  });
  revalidatePath("/purchasing/invoices");
  revalidatePath(`/purchasing/invoices/${id}`);
}

// Lightweight category tag for an existing invoice — same instant-save
// pattern as the event tagger, works on closed invoices.
export async function setInvoiceCategoryAction(id: string, categoryRaw: string | null) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id, locationId: scope.locationId } });
  if (!inv) throw new Error("Not found");
  const category = categoryRaw?.trim() || null;
  await prisma.invoice.update({ where: { id }, data: { category } });
  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: "invoice.set_category", entityType: "Invoice", entityId: id,
    diff: { category },
  });
  revalidatePath("/purchasing/invoices");
  revalidatePath(`/purchasing/invoices/${id}`);
}

// Attach, replace, or remove (null) the invoice photo. Allowed on closed
// invoices too — a photo is documentation, not a financial edit.
export async function setInvoiceImageAction(id: string, dataUrl: string | null) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id, locationId: scope.locationId } });
  if (!inv) throw new Error("Not found");
  const imageDataUrl = validateImageDataUrl(dataUrl);
  // Removing the main file promotes the next page into its place, so the
  // invoice never shows "attached" with nothing in the first slot.
  const next = imageDataUrl ? null : await prisma.invoiceAttachment.findFirst({ where: { invoiceId: id }, orderBy: { createdAt: "asc" } });
  if (next) {
    await prisma.$transaction([
      prisma.invoice.update({ where: { id }, data: { imageDataUrl: next.dataUrl } }),
      prisma.invoiceAttachment.delete({ where: { id: next.id } }),
    ]);
  } else {
    await prisma.invoice.update({ where: { id }, data: { imageDataUrl } });
  }
  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: imageDataUrl ? "invoice.image.attach" : "invoice.image.remove",
    entityType: "Invoice", entityId: id,
  });
  revalidatePath(`/purchasing/invoices/${id}`);
}

export async function closeInvoiceAction(id: string) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id, locationId: scope.locationId } });
  if (!inv) throw new Error("Not found");
  await prisma.invoice.update({
    where: { id },
    data: { closedAt: inv.closedAt ? null : new Date() },
  });
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: inv.closedAt ? "invoice.reopen" : "invoice.close", entityType: "Invoice", entityId: id });
  revalidatePath(`/purchasing/invoices/${id}`);
  revalidatePath("/purchasing/invoices");
}

export async function deleteInvoiceAction(id: string) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({
    where: { id, locationId: scope.locationId },
    include: { items: true },
  });
  if (!inv) throw new Error("Not found");

  await prisma.$transaction(async (tx) => {
    // Reverse all on-hand impacts from this invoice's items
    for (const item of inv.items) {
      await reverseReceipt(tx, {
        locationId: scope.locationId, invoiceId: id, item,
        sourceType: "INVOICE_DELETE", note: `Reversal: invoice ${inv.invoiceNumber} deleted`,
      });
    }
    // InvoiceItem cascades on Invoice delete
    await tx.invoice.delete({ where: { id } });
  });

  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "invoice.delete", entityType: "Invoice", entityId: id, diff: { number: inv.invoiceNumber } });
  revalidatePath("/purchasing/invoices");
  revalidatePath("/inventory");
}

// Add one more photo or PDF page to an invoice. The first file goes in the main
// slot; every later one is kept as a further page. Allowed on closed invoices too.
export async function addInvoiceAttachmentAction(id: string, dataUrl: string) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id, locationId: scope.locationId }, select: { id: true, imageDataUrl: true } });
  if (!inv) throw new Error("Not found");
  const clean = validateImageDataUrl(dataUrl);
  if (!clean) throw new Error("Nothing to attach.");
  if (!inv.imageDataUrl) await prisma.invoice.update({ where: { id }, data: { imageDataUrl: clean } });
  else {
    const count = await prisma.invoiceAttachment.count({ where: { invoiceId: id } });
    if (count >= 20) throw new Error("An invoice can hold 21 files at most.");
    await prisma.invoiceAttachment.create({ data: { invoiceId: id, dataUrl: clean } });
  }
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "invoice.image.attach", entityType: "Invoice", entityId: id });
  revalidatePath(`/purchasing/invoices/${id}`);
  revalidatePath("/purchasing/invoices");
}

// Remove one of the further pages.
export async function removeInvoiceAttachmentAction(invoiceId: string, attachmentId: string) {
  await requireCan("purchasing");
  const scope = await getScope();
  const inv = await prisma.invoice.findFirst({ where: { id: invoiceId, locationId: scope.locationId }, select: { id: true } });
  if (!inv) throw new Error("Not found");
  await prisma.invoiceAttachment.deleteMany({ where: { id: attachmentId, invoiceId } });
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "invoice.image.remove", entityType: "Invoice", entityId: invoiceId });
  revalidatePath(`/purchasing/invoices/${invoiceId}`);
  revalidatePath("/purchasing/invoices");
}

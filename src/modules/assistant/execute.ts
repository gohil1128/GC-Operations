import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { requireCan } from "@/lib/auth";
import type { Scope } from "@/lib/scope";
import { writeAudit } from "@/lib/audit";
import { businessDayFromIso } from "@/lib/date";
import { createInvoiceAction, deleteInvoiceAction } from "@/modules/invoices/actions";
import { applySquareToClose } from "@/modules/cash/square-close";
import { createEmployeeAction } from "@/modules/labor/actions";
import { inviteUserAction } from "@/modules/users/actions";
import type { PendingAction } from "./signing";

/*
  Run a change the person has just confirmed.

  Every branch goes through the same server action the page itself uses, so
  the permission check, validation, stock and audit side effects are the
  ones that already exist — the assistant adds no second way in. (Hand-entered
  sales had no action of their own; that one is here, with the same checks.)
*/
export type Executed = { ok: true; message: string; href?: string; secret?: string } | { ok: false; message: string };

const fd = (o: Record<string, string | number | null | undefined>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined) f.set(k, String(v));
  return f;
};

// createInvoiceAction finishes with redirect() to the new invoice; outside a
// form submission that arrives as a thrown NEXT_REDIRECT carrying the URL.
function redirectTarget(e: unknown): string | null {
  const digest = (e as { digest?: unknown } | null)?.digest;
  if (typeof digest !== "string" || !digest.startsWith("NEXT_REDIRECT")) return null;
  return digest.split(";").find((p) => p.startsWith("/")) ?? "/purchasing/invoices";
}

export async function executePending(action: PendingAction, scope: Scope): Promise<Executed> {
  try {
    switch (action.kind) {
      case "create_invoice": {
        try {
          await createInvoiceAction(fd({
            supplierId: action.supplierId, invoiceDate: action.invoiceDate, dateReceived: action.invoiceDate,
            subtotalDollars: action.subtotal, gstDollars: action.gst, pstDollars: action.pst,
            category: action.category, eventId: action.eventId, invoiceNumber: action.invoiceNumber, internalMemo: action.memo,
          }));
        } catch (e) {
          const href = redirectTarget(e);
          if (href) return { ok: true, message: "Invoice saved.", href };
          throw e;
        }
        return { ok: true, message: "Invoice saved." };
      }
      case "delete_invoice":
        await deleteInvoiceAction(action.invoiceId);
        return { ok: true, message: "Invoice deleted." };
      case "create_employee":
        await createEmployeeAction(fd({ name: action.name, position: action.position, hourlyRateDollars: action.hourlyRate, email: action.email, isActive: "true" }));
        return { ok: true, message: `${action.name} added to staff.`, href: "/labor/employees" };
      case "invite_team_member": {
        const r = await inviteUserAction(fd({ name: action.name, email: action.email, role: action.role }));
        if ("error" in r) return { ok: false, message: r.error };
        return { ok: true, message: `Login created for ${r.email}. Share this temporary password with them; it is shown once and they must change it on first sign-in.`, secret: r.password };
      }
      case "add_sales_day": {
        await requireCan("financials");
        const businessDate = businessDayFromIso(action.date);
        if (action.eventId) {
          const ev = await prisma.event.findFirst({ where: { id: action.eventId, businessId: scope.businessId }, select: { id: true } });
          if (!ev) return { ok: false, message: "That event no longer exists." };
        }
        const data = {
          netSalesCents: Math.round(action.netSales * 100), taxCents: Math.round(action.tax * 100), tipsCents: Math.round(action.tips * 100),
          guestCount: action.transactions, source: "MANUAL" as const,
        };
        // No event named means leave the day's event alone (or take the cash
        // close's, for a new day) — not take it off the event it is on.
        const close = await prisma.cashClose.findUnique({ where: { locationId_businessDate: { locationId: scope.locationId, businessDate } }, select: { eventId: true } });
        // Hand-entered: MANUAL, which the Square sync leaves alone. Item rows
        // from an earlier import would no longer add up to this day, so they go.
        await prisma.$transaction(async (tx) => {
          await tx.dailySales.upsert({
            where: { locationId_businessDate: { locationId: scope.locationId, businessDate } },
            create: { locationId: scope.locationId, businessDate, ...data, eventId: action.eventId ?? close?.eventId ?? null },
            update: { ...data, ...(action.eventId ? { eventId: action.eventId } : {}) },
          });
          await tx.salesItem.deleteMany({ where: { locationId: scope.locationId, businessDate } });
          await applySquareToClose(tx, { locationId: scope.locationId, businessDate, netCents: data.netSalesCents, cardCents: null });
        });
        await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "sales.manual", entityType: "DailySales", diff: { date: action.date, netSalesCents: data.netSalesCents, via: "assistant" } });
        for (const p of ["/dashboard", "/sales", "/reports", "/events"]) revalidatePath(p);
        return { ok: true, message: `Sales for ${action.date} saved.`, href: "/sales" };
      }
    }
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : "That did not go through." };
  }
}

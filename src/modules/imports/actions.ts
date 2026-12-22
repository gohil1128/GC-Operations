"use server";
import { revalidatePath } from "next/cache";
import { prisma } from "@/lib/prisma";
import { getScope } from "@/lib/scope";
import { requireOwner } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { dayStartInstant } from "@/lib/date";

// Delete all imported sales (DailySales + per-item SalesItem) for a single
// business day at the active location. CashClose rows are left as they are: a
// close records that somebody counted a drawer, whatever happens to the sales.
export async function deleteImportedDayAction(iso: string) {
  await requireOwner();
  const scope = await getScope();
  const businessDate = new Date(iso);
  if (isNaN(businessDate.getTime())) throw new Error("Bad date");

  const [salesDeleted, itemsDeleted] = await prisma.$transaction([
    prisma.dailySales.deleteMany({ where: { locationId: scope.locationId, businessDate } }),
    prisma.salesItem.deleteMany({ where: { locationId: scope.locationId, businessDate } }),
    prisma.saleLine.deleteMany({ where: { locationId: scope.locationId, businessDate } }),
  ]);

  await writeAudit({
    businessId: scope.businessId,
    userId: scope.userId,
    action: "import.delete_day",
    entityType: "DailySales",
    diff: { date: iso, salesDeleted: salesDeleted.count, itemsDeleted: itemsDeleted.count },
  });
  revalidatePath("/settings/integrations");
  revalidatePath("/dashboard");
  return { salesDeleted: salesDeleted.count, itemsDeleted: itemsDeleted.count };
}

// Delete every imported sales row tagged with a given event at this location.
export async function deleteImportedEventDataAction(eventId: string) {
  await requireOwner();
  const scope = await getScope();
  const ev = await prisma.event.findFirst({ where: { id: eventId, businessId: scope.businessId } });
  if (!ev) throw new Error("Event not found");

  // The sales log has no event of its own: it goes with the event's days.
  const days = await prisma.dailySales.findMany({ where: { locationId: scope.locationId, eventId }, select: { businessDate: true } });
  const [salesDeleted, itemsDeleted] = await prisma.$transaction([
    prisma.dailySales.deleteMany({ where: { locationId: scope.locationId, eventId } }),
    prisma.salesItem.deleteMany({ where: { locationId: scope.locationId, eventId } }),
    prisma.saleLine.deleteMany({ where: { locationId: scope.locationId, businessDate: { in: days.map((d) => d.businessDate) } } }),
  ]);

  await writeAudit({
    businessId: scope.businessId,
    userId: scope.userId,
    action: "import.delete_event_data",
    entityType: "Event",
    entityId: eventId,
    diff: { event: ev.name, salesDeleted: salesDeleted.count, itemsDeleted: itemsDeleted.count },
  });
  revalidatePath("/settings/integrations");
  revalidatePath("/dashboard");
  return { salesDeleted: salesDeleted.count, itemsDeleted: itemsDeleted.count };
}

// Nuclear option — wipe ALL imported sales at this location. Used when the
// operator wants to "re-enter everything" from scratch.
export async function deleteAllImportedAction() {
  await requireOwner();
  const scope = await getScope();

  const [salesDeleted, itemsDeleted] = await prisma.$transaction([
    prisma.dailySales.deleteMany({ where: { locationId: scope.locationId } }),
    prisma.salesItem.deleteMany({ where: { locationId: scope.locationId } }),
    prisma.saleLine.deleteMany({ where: { locationId: scope.locationId } }),
  ]);

  await writeAudit({
    businessId: scope.businessId,
    userId: scope.userId,
    action: "import.delete_all",
    entityType: "DailySales",
    diff: { locationId: scope.locationId, salesDeleted: salesDeleted.count, itemsDeleted: itemsDeleted.count },
  });
  revalidatePath("/settings/integrations");
  revalidatePath("/dashboard");
  return { salesDeleted: salesDeleted.count, itemsDeleted: itemsDeleted.count };
}

/*
  Tag imported (CSV or Square) days with an event, or clear the tag.

  Square's sync only tags a day by itself when exactly one event's dates cover
  it; everything else comes in untagged. This is how an owner assigns those,
  one day or a whole range. Once a day has a tag the sync keeps it, so a later
  sync never undoes this. The day's item rows move with it, so the event's
  items, premix and totals all follow.
*/
export async function tagImportedDaysAction(isoDays: string[], eventId: string | null) {
  await requireOwner();
  const scope = await getScope();
  const days = [...new Set(isoDays)].map((d) => new Date(d)).filter((d) => !isNaN(d.getTime()));
  if (days.length === 0) throw new Error("No days chosen.");
  if (days.length > 500) throw new Error("That is too many days at once.");
  if (eventId) {
    const ev = await prisma.event.findFirst({ where: { id: eventId, businessId: scope.businessId } });
    if (!ev) throw new Error("Event not found.");
  }
  const where = { locationId: scope.locationId, businessDate: { in: days } };
  const [sales, items] = await prisma.$transaction([
    prisma.dailySales.updateMany({ where, data: { eventId } }),
    prisma.salesItem.updateMany({ where, data: { eventId } }),
  ]);
  await writeAudit({
    businessId: scope.businessId,
    userId: scope.userId,
    action: "import.tag_days",
    entityType: "DailySales",
    diff: { days: days.length, eventId, sales: sales.count, items: items.count },
  });
  for (const p of ["/settings", "/dashboard", "/sales", "/reports", "/events"]) revalidatePath(p, "layout");
  return { days: sales.count };
}

/** Tag every synced/imported day that has no event yet (at this location) with one event. */
export async function tagUntaggedDaysAction(eventId: string) {
  await requireOwner();
  const scope = await getScope();
  const ev = await prisma.event.findFirst({ where: { id: eventId, businessId: scope.businessId } });
  if (!ev) throw new Error("Event not found.");
  const where = { locationId: scope.locationId, eventId: null };
  const [sales, items] = await prisma.$transaction([
    prisma.dailySales.updateMany({ where, data: { eventId } }),
    prisma.salesItem.updateMany({ where, data: { eventId } }),
  ]);
  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: "import.tag_untagged", entityType: "Event", entityId: eventId,
    diff: { event: ev.name, days: sales.count, items: items.count },
  });
  for (const p of ["/settings", "/dashboard", "/sales", "/reports", "/events"]) revalidatePath(p, "layout");
  return { days: sales.count };
}

/*
  Everything that came in today, given one event. "Today" is the business's own
  calendar day (so a late-evening sync still counts), and "came in" means the
  rows were first created today: an older day that a sync merely refreshed is
  left alone.
*/
export async function tagImportedTodayAction(eventId: string) {
  await requireOwner();
  const scope = await getScope();
  const [ev, business] = await Promise.all([
    prisma.event.findFirst({ where: { id: eventId, businessId: scope.businessId } }),
    prisma.business.findUnique({ where: { id: scope.businessId }, select: { timezone: true } }),
  ]);
  if (!ev) throw new Error("Event not found.");
  const since = dayStartInstant(business?.timezone ?? "UTC");
  // By day, items with their day: an item row added today to yesterday's day
  // belongs with yesterday, or the event gets items whose sales are elsewhere.
  const fresh = await prisma.dailySales.findMany({ where: { locationId: scope.locationId, createdAt: { gte: since } }, select: { businessDate: true } });
  const where = { locationId: scope.locationId, businessDate: { in: fresh.map((d) => d.businessDate) } };
  const [sales, items] = await prisma.$transaction([
    prisma.dailySales.updateMany({ where, data: { eventId } }),
    prisma.salesItem.updateMany({ where, data: { eventId } }),
  ]);
  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: "import.tag_today", entityType: "Event", entityId: eventId,
    diff: { event: ev.name, days: sales.count, items: items.count },
  });
  for (const p of ["/settings", "/dashboard", "/sales", "/reports", "/events"]) revalidatePath(p, "layout");
  return { days: sales.count, items: items.count };
}

/** Days already synced with no event whose cash close was tagged: copy the close's event onto the sales. */
export async function applyCashCloseEventsAction() {
  await requireOwner();
  const scope = await getScope();
  const closes = await prisma.cashClose.findMany({
    where: { locationId: scope.locationId, eventId: { not: null } },
    select: { businessDate: true, eventId: true },
  });
  let days = 0;
  for (const c of closes) {
    const where = { locationId: scope.locationId, businessDate: c.businessDate, eventId: null };
    const r = await prisma.dailySales.updateMany({ where, data: { eventId: c.eventId } });
    await prisma.salesItem.updateMany({ where, data: { eventId: c.eventId } });
    days += r.count;
  }
  await writeAudit({
    businessId: scope.businessId, userId: scope.userId,
    action: "import.apply_close_events", entityType: "DailySales", diff: { days },
  });
  for (const p of ["/settings", "/dashboard", "/sales", "/reports", "/events"]) revalidatePath(p, "layout");
  return { days };
}

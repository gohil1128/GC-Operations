"use server";
import { businessDayFromIso, instantFromWallTime, isoFromBusinessDay } from "@/lib/date";
import { revalidatePath } from "next/cache";
import { differenceInMinutes } from "date-fns";
import { prisma } from "@/lib/prisma";
import { getScope } from "@/lib/scope";
import { writeAudit } from "@/lib/audit";
import { toCents } from "@/lib/money";
import { employeeSchema, shiftSchema } from "./schemas";
import { requireCan } from "@/lib/auth";
import { ownedId, requiredOwnedId, assertAllOwned } from "@/lib/ownership";

export async function createEmployeeAction(formData: FormData) {
  await requireCan("labor");
  const scope = await getScope();
  const parsed = employeeSchema.parse({
    name: formData.get("name"),
    email: formData.get("email") || "",
    position: formData.get("position"),
    hourlyRateDollars: formData.get("hourlyRateDollars"),
    isActive: formData.get("isActive") === "on" || formData.get("isActive") === "true",
  });
  const e = await prisma.employee.create({
    data: {
      businessId: scope.businessId,
      name: parsed.name,
      email: parsed.email || null,
      position: parsed.position,
      hourlyRateCents: toCents(parsed.hourlyRateDollars),
      isActive: parsed.isActive,
    },
  });
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "employee.create", entityType: "Employee", entityId: e.id });
  revalidatePath("/labor/employees");
}

const nextDay = (iso: string) => isoFromBusinessDay(new Date(businessDayFromIso(iso).getTime() + 86_400_000));

export async function createShiftAction(payload: unknown) {
  await requireCan("labor");
  const scope = await getScope();
  const parsed = shiftSchema.parse(payload);

  // A shift carries the employee's pay rate into the labor report, so an
  // unowned id would price this business's labour off another one's wages.
  const employeeId = await requiredOwnedId("employee", scope.businessId, parsed.employeeId);
  const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, select: { hourlyRateCents: true } });
  /*
    The grid sends wall-clock times ("2026-11-14T17:00") with no zone. They
    were parsed as UTC, so a 5pm shift was stored as 5pm UTC and the grid,
    which shows times where the business is, displayed it as noon in Toronto.
    They are now read as the business's own local time.
  */
  const tz = (await prisma.business.findUnique({ where: { id: scope.businessId }, select: { timezone: true } }))?.timezone ?? "UTC";
  const start = instantFromWallTime(parsed.start, tz);
  let end = instantFromWallTime(parsed.end, tz);
  // 5pm to 12:30am ends the next day. The form has one date, so an end at or
  // before the start can only mean that.
  if (end < start) end = instantFromWallTime(`${nextDay(parsed.end.slice(0, 10))}${parsed.end.slice(10)}`, tz);
  if (end <= start) throw new Error("Start and end are the same time");
  const minutes = differenceInMinutes(end, start);
  const s = await prisma.shift.create({
    data: {
      locationId: scope.locationId,
      employeeId,
      position: parsed.position,
      start, end,
      scheduledMinutes: minutes,
      // The wage today, kept with the shift: a raise next month must not
      // reprice this one, or every past event's profit moves.
      hourlyRateCents: employee.hourlyRateCents,
      notes: parsed.notes ?? null,
    },
  });
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "shift.create", entityType: "Shift", entityId: s.id });
  revalidatePath("/labor");
}

export async function deleteShiftAction(id: string) {
  await requireCan("labor");
  const scope = await getScope();
  const s = await prisma.shift.findFirst({ where: { id, locationId: scope.locationId } });
  if (!s) throw new Error("Not found");
  await prisma.shift.delete({ where: { id } });
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "shift.delete", entityType: "Shift", entityId: id });
  revalidatePath("/labor");
}

export async function deleteEmployeeAction(id: string) {
  await requireCan("labor");
  const scope = await getScope();
  const e = await prisma.employee.findFirst({ where: { id, businessId: scope.businessId } });
  if (!e) throw new Error("Not found");
  /*
    Someone who has worked cannot be deleted without deleting their worked
    shifts, and those are labour cost in past events: removing them raised
    every one of those events' profit. So a person with past shifts is
    archived (inactive, upcoming shifts dropped) and their history stays.
    Someone who never worked is deleted as before.
  */
  const now = new Date();
  const worked = await prisma.shift.count({ where: { employeeId: id, start: { lt: now } } });
  if (worked > 0) {
    await prisma.$transaction([
      prisma.shift.deleteMany({ where: { employeeId: id, start: { gte: now } } }),
      prisma.employee.update({ where: { id }, data: { isActive: false } }),
    ]);
  } else {
    await prisma.$transaction([
      prisma.shift.deleteMany({ where: { employeeId: id } }),
      prisma.employee.delete({ where: { id } }),
    ]);
  }
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "employee.delete", entityType: "Employee", entityId: id, diff: { name: e.name } });
  revalidatePath("/labor/employees");
  revalidatePath("/labor");
}

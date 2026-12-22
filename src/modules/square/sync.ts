import type { Prisma, PrismaClient, SquareConnection } from "@prisma/client";
import { businessDayFromIso, dayKeyInZone, isoFromBusinessDay } from "@/lib/date";
import { APP_CURRENCY } from "@/lib/money";
import { applySquareToClose } from "@/modules/cash/square-close";
import { addDaysIso, aggregateOrders, refundedElsewhere, startOfDayInZone, tenderTypes, type DayTotals } from "./aggregate";
import { itemCategories } from "@/modules/items/item-category";
import { knownPremixNames } from "./premix";
import { SquareAuthError, type SquareClient, type SquareOrder } from "./client";

/*
  The sync: read Square's completed orders and write them as the app's daily
  sales and per-item rows.

  WHOLE DAYS, ALWAYS. Each day touched is rebuilt from every order Square has
  for it, never incremented. Running it twice, or over a day already imported
  from a CSV, gives the same answer as running it once. There is no "was this
  order counted yet" to get wrong.

  WHAT IT LEAVES ALONE
    - A day whose sales were typed in by hand (source MANUAL). Square would
      know better in most cases, but replacing what a person entered without
      them asking is how numbers stop being trusted; the card lists these days
      so the owner can decide.
    - An event someone tagged a day with. A day nobody tagged is tagged to the
      event whose dates cover it, when exactly one does.
    - A category someone gave an item. New items get Square's category.
    - The cash count on a close. See applySquareToClose.

  HOW FAR BACK
    Every run re-reads a few days behind where the last one finished, because
    Square can still change a recent day: offline payments upload late, and a
    catering invoice is filed when it is paid. Past that it reads forward in
    week-long chunks, saving its place after each, and stops starting new
    chunks when its time budget runs out, so a year of history fills in over a
    few runs instead of timing out on the first.

  THE SALES LOG
    Every order line is also kept as it was rung up (SaleLine), with the moment
    Square recorded it and the moment it was first recorded here. Days that
    were in the app before the log existed are filled in backwards, in whatever
    time a run has left: that pass writes log rows and nothing else, so it can
    never move a total. Hand-entered days get their log too; their figures stay
    as typed.
*/

export const OVERLAP_DAYS = 3;
export const CHUNK_DAYS = 7;
export const RUN_BUDGET_MS = 35_000;
export const RUN_LOCK_MS = 10 * 60_000;
/** The furthest back "Import history" may reach. */
export const MAX_HISTORY_DAYS = 400;
export const INITIAL_LOOKBACK_DAYS = 30;

type Db = PrismaClient;

export type SyncDeps = {
  db: Db;
  squareFor: (c: SquareConnection) => Promise<SquareClient>;
  now?: () => Date;
};

export type SyncResult = {
  ran: boolean;
  note?: string;
  ordersRead: number;
  daysWritten: number;
  /** Days with sales typed in by hand, left as they were. */
  manualDaysKept: string[];
  foreignCurrency: number;
  partial: boolean;
  syncedThroughDay?: string;
  /** Older days whose sale times were filled in on this run. */
  logDaysAdded: number;
  /** True while older days are still waiting for their sale times. */
  logPending: boolean;
  error?: string;
};

const empty = (over: Partial<SyncResult> = {}): SyncResult => ({
  ran: false, ordersRead: 0, daysWritten: 0, manualDaysKept: [], foreignCurrency: 0, partial: false, logDaysAdded: 0, logPending: false, ...over,
});

export async function syncConnection(
  connectionId: string,
  trigger: "cron" | "manual",
  deps: SyncDeps,
  /** `onlyDay` re-reads that one business day (YYYY-MM-DD) and nothing else; where the regular sync has got to is left alone. */
  opts: { onlyDay?: string; /** Hand-entered days (YYYY-MM-DD) the owner has said Square may replace. */ replaceDays?: string[] } = {},
): Promise<SyncResult> {
  const replace = new Set(opts.replaceDays ?? []);
  const now = deps.now ?? (() => new Date());
  const startedAt = now();
  const { db } = deps;

  // Claim the connection, or find another run already has it.
  const claimed = await db.squareConnection.updateMany({
    where: {
      id: connectionId,
      status: "ACTIVE",
      OR: [{ runningSince: null }, { runningSince: { lt: new Date(startedAt.getTime() - RUN_LOCK_MS) } }],
    },
    data: { runningSince: startedAt },
  });
  if (claimed.count === 0) return empty({ note: "Another sync is already running, or Square needs reconnecting." });

  const conn = await db.squareConnection.findUniqueOrThrow({ where: { id: connectionId } });
  const result = empty({ ran: true });

  try {
    if (conn.squareLocationIds.length === 0) {
      result.note = "No Square location is selected.";
      return result;
    }

    const client = await deps.squareFor(conn);
    const tz = conn.timezone;
    const today = dayKeyInZone(startedAt, tz);
    const events = await db.event.findMany({
      where: { businessId: conn.businessId },
      select: { id: true, startDate: true, endDate: true },
    });
    const categoryCache = new Map<string, string>();
    const ownCategories = await itemCategories(conn.locationId, db);
    // When earlier syncs ran, to date the sales they brought in.
    const runs = (await db.squareSyncRun.findMany({
      where: { connectionId: conn.id, error: null }, orderBy: { startedAt: "asc" }, select: { startedAt: true, finishedAt: true },
    }));
    const premixNames = knownPremixNames(
      (await db.salesItem.findMany({
        where: { locationId: conn.locationId, itemName: { startsWith: "Premix · " } },
        distinct: ["itemName"],
        select: { itemName: true },
      })).map((r) => r.itemName),
    );

    const single = opts.onlyDay && opts.onlyDay <= today ? opts.onlyDay : undefined;
    if (opts.onlyDay && !single) {
      result.note = "That day has not happened yet.";
      return result;
    }
    const last = single ?? today;
    let from = single ?? addDaysIso(conn.syncedThroughDay, -OVERLAP_DAYS);
    let through = conn.syncedThroughDay;
    const firstDay = from;

    /** Every completed order for the business days [fromDay, toExclusive). */
    const readOrders = async (fromDay: string, toExclusive: string): Promise<SquareOrder[]> => {
      const startAt = startOfDayInZone(fromDay, tz);
      const endAt = new Date(Math.min(startOfDayInZone(toExclusive, tz).getTime(), startedAt.getTime()));
      const orders: SquareOrder[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.searchOrders({ locationIds: conn.squareLocationIds, startAt, endAt, cursor });
        orders.push(...page.orders);
        cursor = page.cursor;
      } while (cursor);
      result.ordersRead += orders.length;
      return orders;
    };

    while (from <= last) {
      if (now().getTime() - startedAt.getTime() > RUN_BUDGET_MS) { result.partial = true; break; }

      const toExclusive = addDaysIso(from, CHUNK_DAYS) > addDaysIso(last, 1) ? addDaysIso(last, 1) : addDaysIso(from, CHUNK_DAYS);
      const orders = await readOrders(from, toExclusive);

      const earlier = refundedElsewhere(orders);
      const { days, foreignCurrency } = aggregateOrders(
        orders, tz, APP_CURRENCY, premixNames, earlier.length ? tenderTypes(await client.ordersById(earlier)) : undefined,
      );
      result.foreignCurrency += foreignCurrency;

      // Categories are a nicety: a catalog that cannot be read never stops sales landing.
      const unknown = [...days.values()].flatMap((d) => [...d.items.values()].flatMap((i) => [...i.variationIds])).filter((id) => !categoryCache.has(id));
      if (unknown.length) {
        try {
          for (const [k, v] of await client.categoriesFor(unknown)) categoryCache.set(k, v);
        } catch (e) {
          if (e instanceof SquareAuthError) throw e;
        }
      }

      for (const d of [...days.values()].sort((a, b) => a.day.localeCompare(b.day))) {
        if (d.day < from || d.day >= toExclusive) continue; // an order just over a boundary belongs to the neighbouring chunk
        const outcome = await db.$transaction((tx) => writeDay(tx, conn, d, events, categoryCache, ownCategories, replace.has(d.day), runs));
        if (outcome === "manual") result.manualDaysKept.push(d.day);
        else result.daysWritten++;
      }

      // Days before today are final once read in full; today stays open.
      const done = toExclusive > today ? today : toExclusive;
      if (!single && done > through) {
        through = done;
        await db.squareConnection.update({ where: { id: conn.id }, data: { syncedThroughDay: through } });
      }
      from = toExclusive;
    }
    result.syncedThroughDay = through;

    // Then the older days, newest first, for as long as this run has time.
    if (!single && !result.partial) {
      const oldest = await db.dailySales.findFirst({
        where: { locationId: conn.locationId }, orderBy: { businessDate: "asc" }, select: { businessDate: true },
      });
      const floor = oldest ? isoFromBusinessDay(oldest.businessDate) : firstDay;
      let logFrom = conn.saleLogFromDay && conn.saleLogFromDay < firstDay ? conn.saleLogFromDay : firstDay;
      while (logFrom > floor && now().getTime() - startedAt.getTime() <= RUN_BUDGET_MS) {
        const back = addDaysIso(logFrom, -CHUNK_DAYS);
        const chunkFrom = back < floor ? floor : back;
        // Only days the app has: one that was deleted here stays deleted.
        const known = new Map((await db.dailySales.findMany({
          where: { locationId: conn.locationId, businessDate: { gte: businessDayFromIso(chunkFrom), lt: businessDayFromIso(logFrom) } },
          select: { businessDate: true, createdAt: true, source: true },
        })).map((r) => [isoFromBusinessDay(r.businessDate), r]));
        if (known.size > 0) {
          const { days } = aggregateOrders(await readOrders(chunkFrom, logFrom), tz, APP_CURRENCY, premixNames);
          for (const d of days.values()) {
            const row = known.get(d.day);
            if (!row) continue;
            await db.$transaction((tx) => writeLines(tx, conn.locationId, d, row.source === "MANUAL" ? undefined : { ...row, runs }));
            result.logDaysAdded++;
          }
        }
        logFrom = chunkFrom;
        await db.squareConnection.update({ where: { id: conn.id }, data: { saleLogFromDay: logFrom } });
      }
      if (!conn.saleLogFromDay && logFrom === firstDay) {
        await db.squareConnection.update({ where: { id: conn.id }, data: { saleLogFromDay: firstDay } });
      }
      result.logPending = logFrom > floor;
    }
    return result;
  } catch (e) {
    if (e instanceof SquareAuthError) {
      await db.squareConnection.update({
        where: { id: conn.id },
        data: { status: "NEEDS_RECONNECT", statusNote: "Square stopped accepting the saved permission. Reconnect to resume syncing." },
      });
      result.error = "Square needs reconnecting.";
    } else {
      console.error("[square] sync failed:", e instanceof Error ? e.message : e);
      result.error = e instanceof Error ? e.message.slice(0, 200) : "Sync failed.";
    }
    return result;
  } finally {
    await db.squareConnection.update({
      where: { id: conn.id },
      data: {
        runningSince: null,
        lastSyncAt: now(),
        lastResult: { ...result, trigger, at: now().toISOString() } as unknown as Prisma.InputJsonValue,
      },
    }).catch(() => {}); // disconnected mid-run: nothing left to update
    // The history list in Settings; a failure to record it never fails the sync.
    await db.squareSyncRun
      .create({
        data: {
          connectionId: conn.id, trigger, startedAt, finishedAt: now(),
          ordersRead: result.ordersRead, daysWritten: result.daysWritten,
          manualDaysKept: result.manualDaysKept.length, partial: result.partial,
          note: result.note ?? null, error: result.error ?? null,
        },
      })
      .catch(() => {});
  }
}

type Run = { startedAt: Date; finishedAt: Date };

/**
 * Rebuild one day of the sales log. A sale already logged keeps the moment it
 * was first recorded. `importedDay` is a day that was in the app before the
 * log: its sales were recorded when that day was, not now — or, for one made
 * after the day first came in, by the first sync that ran after the sale.
 */
async function writeLines(
  tx: Prisma.TransactionClient,
  locationId: string,
  d: DayTotals,
  importedDay?: { createdAt: Date; runs: Run[] },
) {
  const businessDate = businessDayFromIso(d.day);
  // By order as well as by day, in case Square moved an order to this day.
  const where = { locationId, OR: [{ businessDate }, { orderId: { in: [...new Set(d.lines.map((l) => l.orderId))] } }] };
  const recorded = new Map(
    (await tx.saleLine.findMany({ where, select: { orderId: true, lineKey: true, recordedAt: true } })).map((l) => [`${l.orderId}/${l.lineKey}`, l.recordedAt]),
  );
  const importedAt = (soldAt: Date) =>
    // Once a day has a log, a sale that turns up later was recorded now.
    !importedDay || recorded.size > 0 ? undefined : importedDay.createdAt >= soldAt ? importedDay.createdAt : importedDay.runs.find((r) => r.startedAt >= soldAt)?.finishedAt;
  await tx.saleLine.deleteMany({ where });
  await tx.saleLine.createMany({
    data: d.lines.map((l) => ({
      locationId, businessDate, soldAt: l.soldAt, orderId: l.orderId, lineKey: l.lineKey, itemName: l.itemName,
      qty: l.qty, netSalesCents: l.netCents, taxCents: l.taxCents,
      recordedAt: recorded.get(`${l.orderId}/${l.lineKey}`) ?? importedAt(l.soldAt),
    })),
  });
}

/** Rebuild one business day from Square's totals. */
async function writeDay(
  tx: Prisma.TransactionClient,
  conn: SquareConnection,
  d: DayTotals,
  events: { id: string; startDate: Date; endDate: Date }[],
  categories: Map<string, string>,
  /** What each item is already filed under here, by hand or by an earlier sync. */
  ownCategories: Map<string, string>,
  replaceTyped: boolean,
  runs: Run[],
): Promise<"written" | "manual"> {
  const locationId = conn.locationId;
  const businessDate = businessDayFromIso(d.day);
  // The day may have been imported from a CSV before the log existed.
  const existing = await tx.dailySales.findUnique({ where: { locationId_businessDate: { locationId, businessDate } } });
  // (A hand-typed day never had these sales in it, so they are recorded now.)
  await writeLines(tx, locationId, d, existing && existing.source !== "MANUAL" ? { ...existing, runs } : undefined);
  if (existing?.source === "MANUAL" && !replaceTyped) return "manual";

  const covering = events.filter((e) => e.startDate <= businessDate && businessDate <= e.endDate);
  // A tag already on the day wins; then the event the cash close for that day was tagged
  // with (they are separate records, and the close is where people choose the event);
  // then the one event whose dates cover the day.
  const close = existing?.eventId
    ? null
    : await tx.cashClose.findUnique({
        where: { locationId_businessDate: { locationId, businessDate } },
        select: { eventId: true },
      });
  const eventId = existing?.eventId ?? close?.eventId ?? (covering.length === 1 ? covering[0].id : null);

  const day = {
    netSalesCents: d.netCents,
    taxCents: d.taxCents,
    tipsCents: d.tipsCents,
    guestCount: d.sales, // one sale = one guest, the convention used everywhere else
    eventId,
    source: "POS" as const,
  };
  await tx.dailySales.upsert({
    where: { locationId_businessDate: { locationId, businessDate } },
    create: { locationId, businessDate, ...day },
    update: day,
  });

  const before = await tx.salesItem.findMany({ where: { locationId, businessDate }, select: { id: true, itemName: true, category: true } });
  const byName = new Map(before.map((i) => [i.itemName, i]));
  for (const i of d.items.values()) {
    const prior = byName.get(i.name);
    // Premix is filed under its own category whatever Square calls the item; a
    // category somebody chose by hand still wins (prior, below).
    const squareCategory = i.category ?? [...i.variationIds].map((v) => categories.get(v)).find(Boolean) ?? null;
    const data = {
      category: prior?.category ?? ownCategories.get(i.name) ?? squareCategory,
      qty: i.qty,
      netSalesCents: i.netCents,
      taxCents: i.taxCents,
      txCount: i.txCount,
      eventId,
    };
    if (prior) await tx.salesItem.update({ where: { id: prior.id }, data });
    else await tx.salesItem.create({ data: { locationId, businessDate, itemName: i.name, ...data } });
  }
  // Rows Square no longer has for this day (an item renamed, or a CSV that
  // split items differently) would double-count against the new ones.
  const stale = before.filter((b) => !d.items.has(b.itemName)).map((b) => b.id);
  if (stale.length) await tx.salesItem.deleteMany({ where: { id: { in: stale } } });

  await applySquareToClose(tx, { locationId, businessDate, netCents: d.netCents, cardCents: d.cardCents });
  return "written";
}

import { format, startOfDay, endOfDay, subDays, addDays, differenceInMinutes, eachDayOfInterval } from "date-fns";

export const businessDay = (d: Date | string) => startOfDay(typeof d === "string" ? new Date(d) : d);
export const businessDayEnd = (d: Date | string) => endOfDay(typeof d === "string" ? new Date(d) : d);

/**
 * The last n business days where the business trades, as stored business dates.
 * Counted from ITS today: counted from the server's, the window slid a day
 * forward every evening and the figures on screen moved with it.
 */
export function lastNDays(n: number, timeZone: string): { from: Date; to: Date } {
  const to = businessDayFromIso(todayIsoIn(timeZone));
  return { from: new Date(to.getTime() - (n - 1) * 86_400_000), to };
}

export function dayRange(from: Date, to: Date): Date[] {
  return eachDayOfInterval({ start: startOfDay(from), end: startOfDay(to) });
}

export function fmtDate(d: Date | string, pattern = "MMM d, yyyy"): string {
  return format(typeof d === "string" ? new Date(d) : d, pattern);
}

export function fmtTime(d: Date | string, pattern = "h:mm a"): string {
  return format(typeof d === "string" ? new Date(d) : d, pattern);
}

export function fmtDateTime(d: Date | string): string {
  return format(typeof d === "string" ? new Date(d) : d, "MMM d, yyyy h:mm a");
}

export { startOfDay, endOfDay, subDays, addDays, differenceInMinutes };

/** A YYYY-MM-DD filter param, or undefined when absent/malformed. Prevents an
 *  unparseable query string from reaching Prisma and 500-ing the route. */
export function safeDateParam(v?: string | null): string | undefined {
  if (!v) return undefined;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? undefined : v;
}

/*
  The business day, made independent of where the server happens to run.

  `startOfDay(new Date("2026-09-13"))` was the idiom throughout. It works only
  because production runs UTC: the string parses to UTC midnight, and startOfDay
  in UTC leaves it there. Run the same code in Toronto and it snaps back to the
  12th, so every close, payout, deposit, expense and invoice lands a day early.
  A self-hosted deploy (there is a docker-compose.yml) or a platform that sets
  TZ would silently shift the whole ledger.

  These three functions fix the convention in place instead of inheriting it:
  a business day IS the UTC-midnight instant for that calendar date, written and
  read the same way everywhere. That is exactly what the existing rows already
  contain, so nothing needs migrating.
*/

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** YYYY-MM-DD -> the UTC-midnight instant stored for that day. */
export function businessDayFromIso(iso: string): Date {
  const m = ISO_DAY.exec(iso.trim());
  if (!m) {
    // Not silently coerced: a malformed day would otherwise become a real query
    // against some arbitrary instant, or an Invalid Date that Prisma rejects
    // with a stack trace instead of a message.
    throw new Error(`Not a YYYY-MM-DD date: ${iso}`);
  }
  const [, y, mo, d] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  if (Number.isNaN(date.getTime())) throw new Error(`Not a real date: ${iso}`);
  return date;
}

/** The calendar day a stored business date represents. */
export function isoFromBusinessDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Today's calendar date where the business actually trades.
 *
 * This is the one that was visibly wrong: /cash/new defaulted to the server's
 * UTC date, so from 8pm EDT a market's cash close was filed under tomorrow.
 */
export function todayIsoIn(timeZone: string): string {
  // en-CA gives YYYY-MM-DD directly, which is the format every date param uses.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Format a stored business date. Reads it in UTC, because that is the
 * convention it was written with — `fmtDate` would render it in the viewer's
 * timezone and show the previous day to anyone west of Greenwich.
 */
export function fmtBusinessDate(d: Date | string, pattern = "MMM d, yyyy"): string {
  const date = typeof d === "string" ? businessDayFromIso(d) : d;
  // Shift the UTC wall-clock into local so date-fns, which formats in local
  // time, prints the day the instant actually stands for.
  const shifted = new Date(date.getTime() + date.getTimezoneOffset() * 60_000);
  return format(shifted, pattern);
}

/** The last instant of a business day, for an inclusive `lte` range bound. */
export function endOfBusinessDay(iso: string): Date {
  const start = businessDayFromIso(iso);
  return new Date(start.getTime() + 24 * 3600 * 1000 - 1);
}

/**
 * Tolerant form for values off a query string, where a malformed date means
 * "no filter" rather than a 500. Throwing is right for a write — a close must
 * never be filed against a day nobody named — but a bad ?from= should just be
 * ignored the way it always was.
 */
export function businessDayOrNull(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  try {
    return businessDayFromIso(iso);
  } catch {
    return null;
  }
}

export function endOfBusinessDayOrNull(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  try {
    return endOfBusinessDay(iso);
  } catch {
    return null;
  }
}

/**
 * The last `n` calendar days where the business trades, most recent first.
 *
 * Used to ask which days are missing a cash close. That check compared days
 * built from the SERVER's clock against days stored as UTC midnight, so off a
 * UTC server it worked and anywhere else it reported every day missing.
 */
export function recentBusinessDays(timeZone: string, n: number): string[] {
  const todayUtc = businessDayFromIso(todayIsoIn(timeZone));
  const days: string[] = [];
  for (let i = 0; i < n; i++) {
    days.push(isoFromBusinessDay(new Date(todayUtc.getTime() - i * 24 * 3600 * 1000)));
  }
  return days;
}

/*
  Formatting an instant in a named timezone, identically on server and client.

  date-fns `format` works in whatever timezone the process is in. In a client
  component that means the SERVER renders a shift in UTC and the BROWSER
  re-renders it in the viewer's zone, so React finds different text on hydration
  — and, worse than a warning, a 7pm Vancouver shift is bucketed under the next
  calendar day on the server and the correct one in the browser, so it visibly
  jumps to another column.

  Intl with an explicit timeZone gives the same answer in both places. The zone
  to pass is the business's own, not the viewer's: a schedule belongs to where
  the business trades, so a manager checking it from another province should see
  the same grid their staff do.
*/

/** The YYYY-MM-DD calendar day an instant falls on, in a named zone. */
export function dayKeyInZone(value: Date | string, timeZone: string): string {
  const d = typeof value === "string" ? new Date(value) : value;
  // en-CA formats as YYYY-MM-DD, which is the key shape used everywhere else.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** A short wall-clock time in a named zone, e.g. "7:30pm". */
export function timeInZone(value: Date | string, timeZone: string): string {
  const d = typeof value === "string" ? new Date(value) : value;
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(d)
    .replace(/\s/g, "")
    .toLowerCase();
}

/*
  "Today" / "Yesterday" / a date, for a status line that answers "is this
  thing still running?".

  Deliberately not minutes-ago. The design shows "4m ago" against the POS, but
  what this reads is the last DAY that has sales, and a daily total that
  arrived at 2am would otherwise render as "22h ago" and look broken. Day
  granularity is the truth the data actually carries.
*/
export function relativeDay(d: Date, timeZone: string, now: Date = new Date()): string {
  const day = (x: Date) => businessDayFromIso(dayKeyInZone(x, timeZone));
  const then = day(d);
  const days = Math.round((day(now).getTime() - then.getTime()) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days}d ago`;
  return fmtBusinessDate(then, "MMM d");
}

/** A date and time where the business is, e.g. "Dec 21, 2026, 8:15pm". For real instants, never business dates. */
export function fmtInstant(d: Date, timeZone: string, withTime = true): string {
  const day = fmtBusinessDate(dayKeyInZone(d, timeZone));
  return withTime ? `${day}, ${timeInZone(d, timeZone)}` : day;
}

/** The instant the current calendar day began in the given timezone. */
export function dayStartInstant(timeZone: string, now = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return new Date(now.getTime() - ((n("hour") * 60 + n("minute")) * 60 + n("second")) * 1000);
}

/*
  The instant a wall-clock time happens in a named timezone: "2026-11-14T17:00"
  in Toronto is 22:00 UTC. DST-safe the same way the Square day boundaries are:
  the offset is read at the guess, then again at the answer.
*/
function zoneOffsetMs(at: Date, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(at).map((x) => [x.type, x.value]),
  );
  const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return wall - Math.floor(at.getTime() / 1000) * 1000;
}

export function instantFromWallTime(local: string, timeZone: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local.trim());
  if (!m) return new Date(local);
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let t = wall - zoneOffsetMs(new Date(wall), timeZone);
  t = wall - zoneOffsetMs(new Date(t), timeZone);
  return new Date(t);
}

/*
  The instants an event's business days cover where the business is: from the
  start of its first day to the end of its last, local time. Shifts are real
  instants, so an evening shift at a Toronto market is in the event even
  though it runs past midnight UTC.
*/
export function businessDaysWindow(first: Date, last: Date, timeZone: string): { start: Date; end: Date } {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const next = new Date(last.getTime() + 86_400_000);
  return {
    start: instantFromWallTime(`${iso(first)}T00:00`, timeZone),
    end: new Date(instantFromWallTime(`${iso(next)}T00:00`, timeZone).getTime() - 1),
  };
}

/** A sortable date and time in a named zone, e.g. "2026-12-05 15:42". For exports. */
export function stampInZone(value: Date, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(value).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Today on the device in hand, for a date field's default. (The UTC date is tomorrow all evening.) */
export function deviceTodayIso(): string {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

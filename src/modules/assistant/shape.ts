import { toCsv } from "@/lib/csv";

/*
  Filtering, grouping, totals and the report file: plain functions over rows
  already read, kept apart from the database so they are tested on their own.
*/

export type Row = Record<string, unknown>;
export type Query = {
  dataset: string;
  from?: string;
  to?: string;
  /** Part of an event name, matched against the rows' event column. */
  event?: string;
  /** Text that must appear somewhere in the row. */
  search?: string;
  /** A column to group by, or "month" / "event". */
  group_by?: string;
  sort_by?: string;
  descending?: boolean;
};
export type Table = { columns: string[]; rows: Row[]; totals: Row; dateColumn: string | null };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;
/** What may be added up in a dataset, and a row that is already a total. */
export type Sums = { columns: readonly string[]; isTotal?: (r: Row) => boolean };

const isNum = (v: unknown) => v !== "" && v !== null && v !== undefined && typeof v !== "boolean" && Number.isFinite(Number(v));

function dateColumnOf(columns: string[], rows: Row[]): string | null {
  for (const c of columns) {
    const v = rows.find((r) => r[c] !== "" && r[c] != null)?.[c];
    if (typeof v === "string" && ISO_DAY.test(v)) return c;
  }
  return null;
}

function summable(columns: string[], rows: Row[], allowed: readonly string[]): string[] {
  return columns.filter(
    (c) => allowed.includes(c) && rows.some((r) => isNum(r[c])) && rows.every((r) => r[c] === "" || r[c] == null || isNum(r[c])),
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Filter, group, total and sort rows already read. Pure, so it is tested on its own. */
export function shape(columns: string[], all: Row[], q: Omit<Query, "dataset">, sum: Sums): Table {
  const dateColumn = dateColumnOf(columns, all);
  // The P&L is one row per event, named in its first column.
  const eventCol = columns.find((c) => c.toLowerCase() === "event") ?? columns.find((c) => c === "column");
  // Never ignore a filter: an all-time figure answered to "in November" is wrong
  // and looks right. Say so, and the model picks a dataset that can.
  if ((q.from || q.to) && all.length > 0 && !dateColumn) {
    throw new Error("This dataset has no dates, so it cannot be limited to a period. Use sales, sales-items, invoices, expenses or cash for a date range.");
  }
  if (q.event?.trim() && !eventCol) {
    throw new Error("This dataset has no event on its rows, so it cannot be limited to one. Use sales, sales-items, invoices, expenses, cash or pnl, or event-summary with the event's id.");
  }
  const needle = q.search?.trim().toLowerCase();
  const ev = q.event?.trim().toLowerCase();

  let rows = all.filter((r) => {
    if (dateColumn && (q.from || q.to)) {
      const d = String(r[dateColumn] ?? "").slice(0, 10);
      if (!d || (q.from && d < q.from) || (q.to && d > q.to)) return false;
    }
    if (ev && eventCol && !String(r[eventCol] ?? "").toLowerCase().includes(ev)) return false;
    if (needle && !columns.some((c) => String(r[c] ?? "").toLowerCase().includes(needle))) return false;
    return true;
  });
  let cols = columns;

  if (q.group_by) {
    const key = q.group_by;
    const keyOf = (r: Row) =>
      key === "month" && dateColumn ? String(r[dateColumn] ?? "").slice(0, 7) || "(none)"
      : String(r[columns.find((c) => c.toLowerCase() === key.toLowerCase()) ?? key] ?? "") || "(none)";
    if (key !== "month" && !columns.some((c) => c.toLowerCase() === key.toLowerCase())) {
      throw new Error(`Cannot group by "${key}". Columns: ${columns.join(", ")}, or "month".`);
    }
    rows = rows.filter((r) => !sum.isTotal?.(r));
    const sums = summable(columns, rows, sum.columns);
    const groups = new Map<string, Row>();
    for (const r of rows) {
      const k = keyOf(r);
      const g = groups.get(k) ?? { [key]: k, rows: 0, ...Object.fromEntries(sums.map((s) => [s, 0])) };
      g.rows = (g.rows as number) + 1;
      for (const s of sums) if (isNum(r[s])) g[s] = round2((g[s] as number) + Number(r[s]));
      groups.set(k, g);
    }
    rows = [...groups.values()];
    cols = [key, "rows", ...sums];
  }

  const counted = q.group_by ? rows : rows.filter((r) => !sum.isTotal?.(r));
  const sums = summable(cols, counted, sum.columns);
  const totals: Row = { rows: q.group_by ? rows.reduce((a, r) => a + Number(r.rows), 0) : counted.length };
  for (const s of sums) totals[s] = round2(counted.reduce((a, r) => a + (isNum(r[s]) ? Number(r[s]) : 0), 0));

  const sortCol = q.sort_by ? cols.find((c) => c.toLowerCase() === q.sort_by!.toLowerCase()) : undefined;
  if (sortCol) {
    const dir = q.descending === false ? 1 : -1;
    rows = [...rows].sort((a, b) => {
      const x = a[sortCol], y = b[sortCol];
      const c = isNum(x) && isNum(y) ? Number(x) - Number(y) : String(x ?? "").localeCompare(String(y ?? ""));
      return c * dir;
    });
  } else if (q.group_by === "month") {
    rows = [...rows].sort((a, b) => String(a.month).localeCompare(String(b.month)));
  }
  return { columns: cols, rows, totals, dateColumn };
}

/* ── the downloadable report ── */

export type ReportSection = Query & { heading: string };
export type ReportFile = { name: string; mime: string; data: string };

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const label = (c: string) => c.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (x) => x.toUpperCase());
const MAX_REPORT_ROWS = 2000;

/** A printable HTML report (opens anywhere, prints to PDF) and the same tables as one CSV. */
export function renderReport(opts: { title: string; summary: string; business: string; today: string; sections: { s: ReportSection; t: Table }[] }): ReportFile[] {
  const slug = opts.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "report";
  const table = (t: Table) => {
    const rows = t.rows.slice(0, MAX_REPORT_ROWS);
    const num = (c: string) => rows.some((r) => isNum(r[c]));
    return `<table><thead><tr>${t.columns.map((c) => `<th class="${num(c) ? "n" : ""}">${esc(label(c))}</th>`).join("")}</tr></thead><tbody>${rows
      .map((r) => `<tr>${t.columns.map((c) => `<td class="${num(c) ? "n" : ""}">${esc(r[c])}</td>`).join("")}</tr>`)
      .join("")}</tbody><tfoot><tr>${t.columns.map((c, i) => `<td class="${num(c) ? "n" : ""}">${i === 0 ? "Total" : esc(t.totals[c] ?? "")}</td>`).join("")}</tr></tfoot></table>${
      t.rows.length > MAX_REPORT_ROWS ? `<p class="m">First ${MAX_REPORT_ROWS} of ${t.rows.length} rows; totals cover all of them.</p>` : ""
    }`;
  };
  const filters = (s: ReportSection) =>
    [s.from || s.to ? `${s.from ?? "start"} to ${s.to ?? "today"}` : "", s.event ? `event: ${s.event}` : "", s.search ? `matching “${s.search}”` : "", s.group_by ? `by ${s.group_by}` : ""]
      .filter(Boolean).join(" · ");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(opts.title)}</title>
<style>
body{font:14px/1.5 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;color:#2a1d17;background:#fff;margin:0;padding:24px 16px;max-width:960px;margin:auto}
h1{font-size:24px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 4px}.m{color:#7a6a60;font-size:12px;margin:0 0 8px}
.summary{white-space:pre-wrap;background:#f6efe7;border-radius:16px;padding:16px;margin:16px 0}
.wrap{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:12px}th,td{padding:4px 8px;text-align:left;border-bottom:1px solid #eee;white-space:nowrap}
th{color:#7a6a60;font-weight:600}.n{text-align:right;font-variant-numeric:tabular-nums}tfoot td{font-weight:700;border-top:2px solid #ddd;border-bottom:0}
@media print{body{padding:0}.summary{background:none;border:1px solid #ddd}}
</style></head><body>
<h1>${esc(opts.title)}</h1><p class="m">${esc(opts.business)} · prepared ${esc(opts.today)}</p>
${opts.summary.trim() ? `<div class="summary">${esc(opts.summary.trim())}</div>` : ""}
${opts.sections.map(({ s, t }) => `<h2>${esc(s.heading)}</h2><p class="m">${esc(filters(s))}</p><div class="wrap">${table(t)}</div>`).join("\n")}
</body></html>`;

  const csv = opts.sections
    .map(({ s, t }) => `${s.heading}\n${toCsv([...t.rows.slice(0, MAX_REPORT_ROWS), { [t.columns[0]]: "Total", ...Object.fromEntries(t.columns.slice(1).map((c) => [c, t.totals[c] ?? ""])) }], t.columns)}`)
    .join("\n\n");

  return [
    { name: `${slug}-${opts.today}.html`, mime: "text/html", data: html },
    { name: `${slug}-${opts.today}.csv`, mime: "text/csv", data: csv },
  ];
}

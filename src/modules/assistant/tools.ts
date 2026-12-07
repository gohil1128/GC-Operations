import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { can } from "@/lib/permissions";
import type { Scope } from "@/lib/scope";
import { businessDayFromIso, isoFromBusinessDay } from "@/lib/date";
import { formatMoney } from "@/lib/money";
import { pnlByEvent } from "@/modules/reports/queries";
import { seal, type PendingAction } from "./signing";
import { DATASET_GUIDE, readDataset, renderReport, type ReportFile, type ReportSection } from "./datasets";
import { todayIsoIn } from "@/lib/date";

/*
  What the in-app assistant can do, and nothing more.

  Read tools answer straight away, scoped to the signed-in person's business
  and location. Write tools never write: they check the request, resolve it to
  real records, and return a sealed "pending" change that the person must
  confirm in the app (see signing.ts). Each tool is only offered to roles that
  could do the same thing on the page.
*/

type Tool = Anthropic.Beta.BetaTool;
export type ToolOutcome = { content: string; isError?: boolean; pending?: { token: string; summary: string; kind: PendingAction["kind"] }; files?: ReportFile[] };

const ISO = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date");
const money = z.number().finite().min(0).max(1_000_000);
const cents = (d: number) => Math.round(d * 100);
const QUERY = z.object({
  dataset: z.string().min(1), from: ISO.optional(), to: ISO.optional(), event: z.string().max(100).optional(),
  search: z.string().max(100).optional(), group_by: z.string().max(40).optional(), sort_by: z.string().max(40).optional(),
});

const QUERY_PROPS = {
          dataset: { type: "string", description: DATASET_GUIDE },
          from: { type: "string", description: "YYYY-MM-DD" },
          to: { type: "string", description: "YYYY-MM-DD" },
          event: { type: "string", description: "Part of an event name (event-summary: event id)" },
          search: { type: "string", description: "Text the row must contain" },
          group_by: { type: "string", description: "Column to group and total by, or \"month\"" },
          sort_by: { type: "string", description: "Column to sort by, largest first" },
        } as const;

const DEFS: { tool: Tool; allowed: (s: Scope) => boolean }[] = [
  {
    allowed: () => true,
    tool: {
      name: "list_events",
      description: "Every event (markets, festivals) with its id, name and dates, newest first. Use to find an event's id before tagging anything to it.",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    allowed: (s) => can(s.role, "purchasing"),
    tool: {
      name: "list_suppliers",
      description: "Every supplier with its id and name. Use to find a supplier's id before creating an invoice.",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    allowed: (s) => can(s.role, "purchasing"),
    tool: {
      name: "find_invoices",
      description: "Search invoices by supplier name, invoice number or date range. Returns id, supplier, number, date, total, status and event. Use before deleting one, to get its id.",
      input_schema: {
        type: "object",
        properties: {
          text: { type: "string", description: "Part of a supplier name or invoice number (optional)" },
          from: { type: "string", description: "Earliest invoice date, YYYY-MM-DD (optional)" },
          to: { type: "string", description: "Latest invoice date, YYYY-MM-DD (optional)" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    allowed: (s) => can(s.role, "labor"),
    tool: {
      name: "list_employees",
      description: "Staff on the schedule: id, name, position, hourly wage and whether active.",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    allowed: (s) => can(s.role, "exports"),
    tool: {
      name: "query_data",
      description: "Look up any data in the app, filtered by date, event or text, optionally grouped. Returns totals over all matching rows plus the first rows.",
      input_schema: {
        type: "object",
        properties: { ...QUERY_PROPS, limit: { type: "integer", description: "Rows to return, default 20, max 200" } },
        required: ["dataset"],
        additionalProperties: false,
      },
    },
  },
  {
    allowed: (s) => can(s.role, "exports"),
    tool: {
      name: "create_report",
      description: "Make a downloadable report (printable page + CSV) with your written analysis and 1-6 tables, each a query_data query. Use when asked for a report, file or download, after looking the data up.",
      input_schema: {
        type: "object",
        properties: {
          title: { type: "string" },
          summary: { type: "string", description: "Your analysis: key numbers, trends, suggestions" },
          sections: {
            type: "array",
            items: {
              type: "object",
              properties: { heading: { type: "string" }, dataset: { type: "string" }, from: { type: "string" }, to: { type: "string" }, event: { type: "string" }, search: { type: "string" }, group_by: { type: "string" }, sort_by: { type: "string" } },
              required: ["heading", "dataset"],
              additionalProperties: false,
            },
          },
        },
        required: ["title", "summary", "sections"],
        additionalProperties: false,
      },
    },
  },
  // ── writes: each returns a change for the person to confirm ──
  {
    allowed: (s) => can(s.role, "purchasing"),
    tool: {
      name: "create_invoice",
      description: "Prepare a new supplier invoice (totals only). The person must confirm it in the app before it is saved. Get the supplier id from list_suppliers and the event id from list_events.",
      input_schema: {
        type: "object",
        properties: {
          supplier_id: { type: "string" },
          invoice_date: { type: "string", description: "YYYY-MM-DD" },
          subtotal: { type: "number", description: "Amount before tax, in dollars" },
          gst: { type: "number", description: "GST in dollars, 0 if none" },
          pst: { type: "number", description: "PST in dollars, 0 if none" },
          category: { type: "string", description: "Invoice category (optional)" },
          event_id: { type: "string", description: "Event id, or \"all\" for a cost shared by every event (optional)" },
          invoice_number: { type: "string", description: "The supplier's invoice number (optional)" },
          memo: { type: "string", description: "A short note (optional)" },
        },
        required: ["supplier_id", "invoice_date", "subtotal", "gst", "pst"],
        additionalProperties: false,
      },
    },
  },
  {
    allowed: (s) => can(s.role, "purchasing"),
    tool: {
      name: "delete_invoice",
      description: "Prepare deleting an invoice by id (from find_invoices). The person must confirm it in the app.",
      input_schema: { type: "object", properties: { invoice_id: { type: "string" } }, required: ["invoice_id"], additionalProperties: false },
    },
  },
  {
    allowed: (s) => can(s.role, "financials"),
    tool: {
      name: "add_sales_day",
      description: "Prepare entering one business day's sales by hand (replaces that day's figures, which then stay as entered: a Square sync will not overwrite them). The person must confirm it in the app.",
      input_schema: {
        type: "object",
        properties: {
          date: { type: "string", description: "YYYY-MM-DD" },
          net_sales: { type: "number", description: "Net sales in dollars, before tax and tips" },
          tax: { type: "number", description: "Tax collected in dollars" },
          tips: { type: "number", description: "Tips in dollars" },
          transactions: { type: "integer", description: "Number of transactions" },
          event_id: { type: "string", description: "Event id the day belongs to (optional)" },
        },
        required: ["date", "net_sales", "tax", "tips", "transactions"],
        additionalProperties: false,
      },
    },
  },
  {
    allowed: (s) => can(s.role, "labor"),
    tool: {
      name: "create_employee",
      description: "Prepare adding a staff member to the schedule (name, position, hourly wage). This is not a login; for an app login use invite_team_member. The person must confirm it in the app.",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string" },
          position: { type: "string" },
          hourly_rate: { type: "number", description: "Wage in dollars per hour" },
          email: { type: "string", description: "Optional" },
        },
        required: ["name", "position", "hourly_rate"],
        additionalProperties: false,
      },
    },
  },
  {
    allowed: (s) => s.role === "OWNER",
    tool: {
      name: "invite_team_member",
      description: "Prepare creating an app login for someone (name, email, role OWNER, MANAGER or STAFF). After the owner confirms, a temporary password is shown to them once. The person must confirm it in the app.",
      input_schema: {
        type: "object",
        properties: { name: { type: "string" }, email: { type: "string" }, role: { type: "string", enum: ["OWNER", "MANAGER", "STAFF"] } },
        required: ["name", "email", "role"],
        additionalProperties: false,
      },
    },
  },
];

export function toolsFor(scope: Scope): Tool[] {
  return DEFS.filter((d) => d.allowed(scope)).map((d) => d.tool);
}

const json = (v: unknown) => JSON.stringify(v);
const pending = (scope: Scope, action: PendingAction, summary: string): ToolOutcome => ({
  content: `Prepared, not saved: "${summary}". It is waiting for the person to tap Confirm in the app. Do not say it has been done.`,
  pending: { token: seal(action, scope.userId, scope.businessId), summary, kind: action.kind },
});

async function eventIdOrNull(scope: Scope, raw: string | undefined): Promise<string | null> {
  if (!raw) return null;
  if (raw === "all") return "all";
  const ev = await prisma.event.findFirst({ where: { id: raw, businessId: scope.businessId }, select: { id: true } });
  if (!ev) throw new Error(`No event with id ${raw}. Use list_events.`);
  return ev.id;
}

export async function runTool(name: string, input: unknown, scope: Scope): Promise<ToolOutcome> {
  const def = DEFS.find((d) => d.tool.name === name);
  if (!def || !def.allowed(scope)) return { content: `The tool ${name} is not available to this person.`, isError: true };
  try {
    switch (name) {
      case "query_data": {
        const p = QUERY.extend({ limit: z.number().int().min(1).max(200).optional() }).parse(input);
        const t = await readDataset(scope, p);
        const limit = p.limit ?? 20;
        return {
          content: json({
            dataset: p.dataset, columns: t.columns, matching_rows: t.rows.length, totals: t.totals,
            rows: t.rows.slice(0, limit), ...(t.rows.length > limit ? { note: `Showing ${limit} of ${t.rows.length}; totals cover all.` } : {}),
          }),
        };
      }
      case "create_report": {
        const p = z.object({ title: z.string().min(1).max(120), summary: z.string().max(8000), sections: z.array(QUERY.extend({ heading: z.string().min(1).max(120) })).min(1).max(6) }).parse(input);
        const business = await prisma.business.findUnique({ where: { id: scope.businessId }, select: { name: true, timezone: true } });
        const today = todayIsoIn(business?.timezone ?? "UTC");
        const sections: { s: ReportSection; t: Awaited<ReturnType<typeof readDataset>> }[] = [];
        for (const s of p.sections) sections.push({ s, t: await readDataset(scope, s) });
        const files = renderReport({ title: p.title, summary: p.summary, business: business?.name ?? "", today, sections });
        return {
          content: `Report "${p.title}" is ready to download in the app (${sections.map(({ s, t }) => `${s.heading}: ${t.rows.length} rows`).join("; ")}). Tell the person in one line; do not repeat the whole report.`,
          files,
        };
      }
      case "list_events": {
        const evs = await prisma.event.findMany({ where: { businessId: scope.businessId }, orderBy: { startDate: "desc" }, take: 200, select: { id: true, name: true, startDate: true, endDate: true } });
        return { content: json(evs.map((e) => ({ id: e.id, name: e.name, from: isoFromBusinessDay(e.startDate), to: isoFromBusinessDay(e.endDate) }))) };
      }
      case "list_suppliers": {
        const ss = await prisma.supplier.findMany({ where: { businessId: scope.businessId }, orderBy: { name: "asc" }, select: { id: true, name: true } });
        return { content: json(ss) };
      }
      case "find_invoices": {
        const p = z.object({ text: z.string().max(100).optional(), from: ISO.optional(), to: ISO.optional() }).parse(input);
        const rows = await prisma.invoice.findMany({
          where: {
            locationId: scope.locationId,
            ...(p.text ? { OR: [{ invoiceNumber: { contains: p.text, mode: "insensitive" } }, { supplier: { name: { contains: p.text, mode: "insensitive" } } }] } : {}),
            ...(p.from || p.to ? { invoiceDate: { ...(p.from ? { gte: businessDayFromIso(p.from) } : {}), ...(p.to ? { lte: businessDayFromIso(p.to) } : {}) } } : {}),
          },
          orderBy: { invoiceDate: "desc" },
          take: 25,
          select: { id: true, invoiceNumber: true, invoiceDate: true, totalCents: true, closedAt: true, appliesToAllEvents: true, supplier: { select: { name: true } }, event: { select: { name: true } } },
        });
        return {
          content: json(rows.map((r) => ({
            id: r.id, supplier: r.supplier.name, number: r.invoiceNumber, date: isoFromBusinessDay(r.invoiceDate), total: formatMoney(r.totalCents),
            status: r.closedAt ? "closed" : "open", event: r.appliesToAllEvents ? "all events" : r.event?.name ?? null,
          }))),
        };
      }
      case "list_employees": {
        const es = await prisma.employee.findMany({ where: { businessId: scope.businessId }, orderBy: { name: "asc" }, select: { id: true, name: true, position: true, hourlyRateCents: true, isActive: true } });
        return { content: json(es.map((e) => ({ id: e.id, name: e.name, position: e.position, wage: formatMoney(e.hourlyRateCents), active: e.isActive }))) };
      }
      case "create_invoice": {
        const p = z.object({
          supplier_id: z.string().min(1), invoice_date: ISO, subtotal: money, gst: money, pst: money,
          category: z.string().max(80).optional(), event_id: z.string().optional(), invoice_number: z.string().max(60).optional(), memo: z.string().max(300).optional(),
        }).parse(input);
        const supplier = await prisma.supplier.findFirst({ where: { id: p.supplier_id, businessId: scope.businessId }, select: { id: true, name: true } });
        if (!supplier) throw new Error("No supplier with that id. Use list_suppliers.");
        const eventId = await eventIdOrNull(scope, p.event_id);
        const total = cents(p.subtotal) + cents(p.gst) + cents(p.pst);
        return pending(scope, {
          kind: "create_invoice", supplierId: supplier.id, invoiceDate: p.invoice_date, subtotal: p.subtotal, gst: p.gst, pst: p.pst,
          category: p.category ?? null, eventId, invoiceNumber: p.invoice_number ?? null, memo: p.memo ?? null,
        }, `New invoice from ${supplier.name} on ${p.invoice_date} for ${formatMoney(total)}`);
      }
      case "delete_invoice": {
        const p = z.object({ invoice_id: z.string().min(1) }).parse(input);
        const inv = await prisma.invoice.findFirst({ where: { id: p.invoice_id, locationId: scope.locationId }, select: { id: true, invoiceNumber: true, totalCents: true, invoiceDate: true, supplier: { select: { name: true } } } });
        if (!inv) throw new Error("No invoice with that id here. Use find_invoices.");
        return pending(scope, { kind: "delete_invoice", invoiceId: inv.id },
          `Delete ${inv.supplier.name} invoice ${inv.invoiceNumber ?? ""} of ${isoFromBusinessDay(inv.invoiceDate)} for ${formatMoney(inv.totalCents)}`.replace(/\s+/g, " "));
      }
      case "add_sales_day": {
        const p = z.object({ date: ISO, net_sales: money, tax: money, tips: money, transactions: z.number().int().min(0).max(100_000), event_id: z.string().optional() }).parse(input);
        const eventId = await eventIdOrNull(scope, p.event_id);
        if (eventId === "all") throw new Error("A sales day belongs to one event, not all of them.");
        return pending(scope, { kind: "add_sales_day", date: p.date, netSales: p.net_sales, tax: p.tax, tips: p.tips, transactions: p.transactions, eventId },
          `Sales for ${p.date}: ${formatMoney(cents(p.net_sales))} net, ${p.transactions} transactions`);
      }
      case "create_employee": {
        const p = z.object({ name: z.string().min(1).max(80), position: z.string().min(1).max(60), hourly_rate: money, email: z.string().email().optional() }).parse(input);
        return pending(scope, { kind: "create_employee", name: p.name, position: p.position, hourlyRate: p.hourly_rate, email: p.email ?? null },
          `Add ${p.name} (${p.position}) at ${formatMoney(cents(p.hourly_rate))}/hr`);
      }
      case "invite_team_member": {
        const p = z.object({ name: z.string().min(1).max(80), email: z.string().email(), role: z.enum(["OWNER", "MANAGER", "STAFF"]) }).parse(input);
        return pending(scope, { kind: "invite_team_member", name: p.name, email: p.email.toLowerCase(), role: p.role },
          `Create a ${p.role.toLowerCase()} login for ${p.name} <${p.email.toLowerCase()}>`);
      }
    }
    return { content: `Unknown tool ${name}.`, isError: true };
  } catch (e) {
    const msg = e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : e instanceof Error ? e.message : String(e);
    return { content: msg.slice(0, 500), isError: true };
  }
}

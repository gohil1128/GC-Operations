/*
  The short line the chat shows while a tool runs ("Looking up sales…"), so a
  long answer never sits on a bare spinner. Write tools only prepare a change,
  so their lines say "Preparing".
*/

const FIXED: Record<string, string> = {
  list_events: "Looking up events…",
  list_suppliers: "Looking up suppliers…",
  find_invoices: "Finding invoices…",
  list_employees: "Looking up staff…",
  create_report: "Writing the report…",
  create_invoice: "Preparing the invoice…",
  delete_invoice: "Preparing the delete…",
  add_sales_day: "Preparing the sales day…",
  create_employee: "Preparing the staff member…",
  invite_team_member: "Preparing the invite…",
};

/** `labelOf` names a dataset key for query_data ("sales-items" → "Sales by item"). */
export function toolStatus(name: string, input: unknown, labelOf: (key: string) => string | undefined = () => undefined): string {
  if (name === "query_data") {
    const key = typeof input === "object" && input && "dataset" in input ? String((input as { dataset: unknown }).dataset) : "";
    const label = key ? labelOf(key) ?? key.replace(/-/g, " ") : "";
    return label ? `Looking up ${label.toLowerCase()}…` : "Looking up the data…";
  }
  return FIXED[name] ?? "Working…";
}

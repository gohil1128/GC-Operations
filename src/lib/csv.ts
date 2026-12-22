import Papa from "papaparse";

const FORMULA = /^(?!-?\d+(\.\d+)?$)[=+\-@\t\r]/;

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  if (rows.length === 0) {
    return columns ? columns.join(",") + "\n" : "";
  }
  // Anything a spreadsheet would run as a formula is escaped, except a plain
  // negative number: "-20.00" escaped to "'-20.00" is text, and a SUM skips it.
  return Papa.unparse(rows, { columns, header: true, escapeFormulae: FORMULA as unknown as boolean });
}

export function parseCsv<T = Record<string, string>>(input: string): T[] {
  const parsed = Papa.parse<T>(input, { header: true, skipEmptyLines: true });
  return parsed.data;
}

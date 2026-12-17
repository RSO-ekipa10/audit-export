import type { AuditEntry } from "./upstream.js";

// CSV by RFC 4180: a header row, commas, CRLF after every record, double quotes around a field that holds a comma, a
// quote or a line break (a quote inside is doubled). The text is UTF-8. The payload of an entry is any JSON value, so
// it fills one column as JSON text.

export const CSV_COLUMNS = [
  "seq",
  "eventId",
  "eventType",
  "source",
  "subject",
  "actor",
  "occurredAt",
  "recordedAt",
  "correlationId",
  "causationId",
  "prevHash",
  "hash",
  "payload",
] as const;

/** Without it a spreadsheet may take the file for a local code page and garble non-ASCII text. */
export const UTF8_BOM = "﻿";

// A spreadsheet runs a cell that starts with one of these as a formula (CSV injection). With an apostrophe in front
// it shows the cell as text.
const FORMULA_START = /^[=+\-@\t\r]/;
const MUST_QUOTE = /[",\r\n]/;

function cellText(value: unknown): string {
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      return value === null || value === undefined ? "" : (JSON.stringify(value) ?? "");
  }
}

export function csvCell(value: unknown): string {
  const text = cellText(value);
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return MUST_QUOTE.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const record = (cells: readonly unknown[]): string => `${cells.map(csvCell).join(",")}\r\n`;

/** The whole file: the header, then one record per entry in the order given. */
export function writeCsv(entries: readonly AuditEntry[], options: { bom: boolean }): string {
  const records = entries.map((entry) => record(CSV_COLUMNS.map((column) => (column === "payload" ? JSON.stringify(entry[column]) : entry[column]))));
  return `${options.bom ? UTF8_BOM : ""}${record(CSV_COLUMNS)}${records.join("")}`;
}

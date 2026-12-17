import { ExportProblem } from "./problems.js";
import type { FieldError } from "./problems.js";

// The caller's query: `format` and the filters of GET /v1/audit (contracts/audit.openapi.yaml), held to the limits the
// contract gives them. Paging belongs to the function, so `limit` and `cursor` are refused like any unknown name: a
// typo has to fail loudly, not export other rows than the caller meant.

export const EXPORT_FORMATS = ["csv", "jsonl"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export type Filter = readonly [name: string, value: string];

export interface ExportQuery {
  format: ExportFormat;
  /** What goes to the audit service, in a fixed order; `type` once per value, each as it was sent. */
  filters: readonly Filter[];
  /** Which filters are set. The log gets these, never the values: a value can name a user. */
  filterNames: readonly string[];
}

const TIME_FILTERS = ["from", "to"] as const;
const TEXT_FILTERS = ["correlationId", "actor", "subject"] as const;
/** Every name the query may hold; contracts/openapi.yaml lists the same ones. */
export const EXPORT_PARAMETERS: readonly string[] = ["format", "type", ...TIME_FILTERS, ...TEXT_FILTERS];
const PAGING: readonly string[] = ["limit", "cursor"];
const MAX_TYPES = 20;
const MAX_TEXT = 255;

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt\s](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-](\d{2})(?::?(\d{2}))?)$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** RFC 3339 with a zone, read like the contract's `date-time` format: a real calendar day, no leap second. */
export function isDateTime(text: string): boolean {
  const match = DATE_TIME.exec(text);
  if (!match) return false;
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0, zoneHour = 0, zoneMinute = 0] = match
    .slice(1)
    .map((part: string | undefined) => Number(part ?? "0"));
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leapYear ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  return day >= 1 && day <= days && hour <= 23 && minute <= 59 && second <= 59 && zoneHour <= 23 && zoneMinute <= 59;
}

export function parseExportQuery(query: URLSearchParams): ExportQuery {
  const errors: FieldError[] = [];
  const refuse = (field: string, message: string): void => void errors.push({ field, message });

  for (const name of new Set(query.keys())) {
    if (EXPORT_PARAMETERS.includes(name)) continue;
    refuse(name, PAGING.includes(name) ? "is not accepted: the export pages through the log by itself" : "is not a parameter of this export");
  }

  /** A parameter that may come once: its value, or undefined when it is absent or was refused. */
  const once = (name: string): string | undefined => {
    const [value, ...repeats] = query.getAll(name);
    if (value === undefined) return undefined;
    if (repeats.length > 0) refuse(name, "must be given once");
    else if (value === "") refuse(name, "must not be empty");
    else return value;
    return undefined;
  };

  const asked = once("format");
  const format = EXPORT_FORMATS.find((known) => known === asked);
  if (asked !== undefined && format === undefined) refuse("format", `must be ${EXPORT_FORMATS.join(" or ")}`);

  const filters: Filter[] = [];

  // GET /v1/audit takes `type` repeated or as a comma list and counts what is left after trimming and dropping empty
  // parts and repeats. The same count here; the value itself travels on untouched.
  const types = query.getAll("type");
  const distinct = new Set<string>();
  for (const value of types) {
    if (value === "" || value.length > MAX_TEXT) {
      refuse("type", `each event type must be 1 to ${MAX_TEXT} characters`);
      continue;
    }
    for (const part of value.split(",")) if (part.trim() !== "") distinct.add(part.trim());
    filters.push(["type", value]);
  }
  if (types.length > MAX_TYPES || distinct.size > MAX_TYPES) refuse("type", `must hold at most ${MAX_TYPES} event types`);

  for (const name of TIME_FILTERS) {
    const value = once(name);
    if (value === undefined) continue;
    if (isDateTime(value)) filters.push([name, value]);
    else refuse(name, "must be an ISO 8601 date and time with a zone, for example 2026-01-31T00:00:00Z");
  }

  for (const name of TEXT_FILTERS) {
    const value = once(name);
    if (value === undefined) continue;
    if (value.length <= MAX_TEXT) filters.push([name, value]);
    else refuse(name, `must be at most ${MAX_TEXT} characters`);
  }

  if (errors.length > 0) {
    const detail = `The request is invalid: ${errors.map(({ field, message }) => `${field} ${message}`).join("; ")}`;
    throw new ExportProblem(400, "validation_failed", detail, errors);
  }
  return { format: format ?? "csv", filters, filterNames: [...new Set(filters.map(([name]) => name))] };
}

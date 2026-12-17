import type { AuditEntry } from "./upstream.js";

// JSON Lines: every entry on a line of its own, with all the fields the audit service sent. JSON.stringify never
// writes a raw line break, so a line is always one whole entry. Nothing is escaped for spreadsheets: this format is
// for programs.
export function writeJsonLines(entries: readonly AuditEntry[]): string {
  return entries.map((entry) => `${JSON.stringify(entry)}\n`).join("");
}

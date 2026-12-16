import { ExportProblem } from "./problems.js";
import type { Filter } from "./query.js";
import { UpstreamRejected } from "./upstream.js";
import type { AuditEntry, AuditPage, PageSource } from "./upstream.js";

// Reads the log from the newest entry down, following the cursor of GET /v1/audit until the log ends or the row cap is
// reached. Everything is collected before anything is answered: only so is the status known before the first byte,
// and a failure on page 40 is an error instead of a 200 with a file that stops somewhere and looks complete.

export interface CollectOptions {
  filters: readonly Filter[];
  maxRows: number;
  pageSize: number;
  authorization: string;
  correlationId: string;
  /** Epoch milliseconds at which the export ends; the signal aborts at that moment. */
  deadlineAt: number;
}

export interface Collected {
  entries: AuditEntry[];
  /** True when the log holds more entries than the cap let through. */
  truncated: boolean;
  pages: number;
}

const badResponse = (detail: string): ExportProblem => new ExportProblem(502, "upstream_bad_response", detail);

export async function collectEntries(source: PageSource, options: CollectOptions, signal: AbortSignal): Promise<Collected> {
  const { maxRows, pageSize, ...request } = options;
  const entries: AuditEntry[] = [];
  const followed = new Set<string>();
  let cursor: string | null = null;

  for (let pages = 1; ; pages += 1) {
    const room = maxRows - entries.length;
    const asked: string | null = cursor;
    const page: AuditPage = await source.fetchPage({ ...request, limit: Math.min(pageSize, room), cursor: asked }, signal).catch((error: unknown) => {
      // The first page proved the filters fine, so a later 400 is about the cursor, which audit issued itself.
      if (asked !== null && error instanceof UpstreamRejected && error.status === 400) {
        throw badResponse("The audit service refused a cursor it had issued");
      }
      throw error;
    });

    // A cursor promises more entries; an empty page that still carries one would be followed for ever.
    const next = page.nextCursor;
    if (page.items.length === 0 && next !== null) throw badResponse("The audit service sent an empty page with a cursor");

    // A page longer than asked for never takes the result past the cap.
    entries.push(...page.items.slice(0, room));
    if (entries.length >= maxRows) return { entries, truncated: next !== null || page.items.length > room, pages };
    if (next === null) return { entries, truncated: false, pages };

    if (followed.has(next)) throw badResponse("The audit service sent a cursor that does not move on");
    followed.add(next);
    cursor = next;
  }
}

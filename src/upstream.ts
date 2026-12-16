import type { FieldError } from "./problems.js";
import type { Filter } from "./query.js";

// Client of the audit service behind the gateway's public address. A page is one GET /v1/audit with the caller's own
// bearer token, so the tenant and the role are checked where they always are (audit and the gateway) and no database
// is ever in reach of the function.

/** An entry as audit sends it (AuditEntry in contracts/audit.openapi.yaml). Fields unknown here are kept. */
export type AuditEntry = Record<string, unknown>;

export interface AuditPage {
  items: AuditEntry[];
  nextCursor: string | null;
}

export interface PageRequest {
  /** Validated filters, sent on unchanged. */
  filters: readonly Filter[];
  limit: number;
  cursor: string | null;
  /** The caller's Authorization header. Forwarded, never logged. */
  authorization: string;
  correlationId: string;
}

export interface PageSource {
  fetchPage(request: PageRequest, signal: AbortSignal): Promise<AuditPage>;
}

/** The parts of an upstream problem body that are passed on; the rest of the body is not trusted. */
export interface UpstreamProblem {
  code?: string;
  detail?: string;
  errors?: FieldError[];
}

abstract class UpstreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Audit answered, and asking again would get the same answer. */
export class UpstreamRejected extends UpstreamError {
  constructor(
    readonly status: number,
    readonly problem: UpstreamProblem,
    readonly retryAfterMs?: number,
    readonly wwwAuthenticate?: string,
  ) {
    super(`The audit service answered ${status}`);
  }
}

/** Audit cannot be used right now: the network failed, or it answered 502, 503 or 504. */
export class UpstreamTransient extends UpstreamError {
  constructor(
    readonly reason: "network" | "status",
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(`The audit service is not reachable (${status === undefined ? reason : `${reason} ${status}`})`);
  }
}

/** A redirect, or a 200 whose body is not an audit page. */
export class UpstreamBadResponse extends UpstreamError {}

export interface UpstreamOptions {
  /** The gateway's public address, with its path prefix if it has one and no trailing slash. */
  baseUrl: string;
  fetchFn?: typeof fetch;
}

// Every form of an HTTP date starts with the name of the day. Date.parse alone would also read "1.5" or "-3" as a date.
const HTTP_DATE = /^[A-Za-z]{3,9},? /;

/** Retry-After in milliseconds; the header holds whole seconds or an HTTP date (RFC 9110, 10.2.3). */
export function parseRetryAfter(header: string | null, nowMs: number): number | undefined {
  const value = header?.trim() ?? "";
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = HTTP_DATE.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const PROBLEM_CODE = /^[a-z0-9_]{1,64}$/;
const clipped = (value: unknown, length: number): string | undefined => (typeof value === "string" && value !== "" ? value.slice(0, length) : undefined);

// The body of an error answer comes from the network: only a well-formed code, a clipped detail and clipped field
// errors survive.
function readProblem(text: string): UpstreamProblem {
  const body = parseJson(text);
  if (!isRecord(body)) return {};
  const problem: UpstreamProblem = {};
  if (typeof body["code"] === "string" && PROBLEM_CODE.test(body["code"])) problem.code = body["code"];
  const detail = clipped(body["detail"], 500);
  if (detail !== undefined) problem.detail = detail;
  const errors: FieldError[] = [];
  for (const item of Array.isArray(body["errors"]) ? body["errors"].slice(0, 20) : []) {
    const field = isRecord(item) ? clipped(item["field"], 100) : undefined;
    const message = isRecord(item) ? clipped(item["message"], 200) : undefined;
    if (field !== undefined && message !== undefined) errors.push({ field, message });
  }
  if (errors.length > 0) problem.errors = errors;
  return problem;
}

function readPage(text: string): AuditPage {
  const body = parseJson(text);
  if (body === undefined) throw new UpstreamBadResponse("The audit service sent a body that is not JSON");
  const { items, nextCursor }: Record<string, unknown> = isRecord(body) ? body : {};
  const cursorOk = nextCursor === null || (typeof nextCursor === "string" && nextCursor !== "");
  if (!Array.isArray(items) || !items.every(isRecord) || !cursorOk) {
    throw new UpstreamBadResponse("The audit service sent a page that does not match its contract");
  }
  return { items, nextCursor };
}

export class UpstreamClient implements PageSource {
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: UpstreamOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async fetchPage(request: PageRequest, signal: AbortSignal): Promise<AuditPage> {
    const url = new URL(`${this.options.baseUrl}/v1/audit`);
    for (const [name, value] of request.filters) url.searchParams.append(name, value);
    url.searchParams.set("limit", String(request.limit));
    if (request.cursor !== null) url.searchParams.set("cursor", request.cursor);

    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json", authorization: request.authorization, "x-correlation-id": request.correlationId },
        // Following a redirect would hand the caller's token to another address.
        redirect: "manual",
        signal,
      });
      text = await response.text();
    } catch (error) {
      // The caller gave up: that is not a failure of the audit service.
      if (signal.aborted) throw error;
      throw new UpstreamTransient("network");
    }

    const { status, headers } = response;
    if (status === 200) return readPage(text);
    const retryAfterMs = parseRetryAfter(headers.get("retry-after"), Date.now());
    if (status === 502 || status === 503 || status === 504) throw new UpstreamTransient("status", status, retryAfterMs);
    if (status >= 300 && status < 400) throw new UpstreamBadResponse(`The audit service answered a redirect (${status})`);
    throw new UpstreamRejected(status, readProblem(text), retryAfterMs, headers.get("www-authenticate") ?? undefined);
  }
}

import { ConsecutiveBreaker, DelegateBackoff, TimeoutStrategy, circuitBreaker, handleWhen, retry, timeout, wrap } from "cockatiel";
import type { IRetryBackoffContext } from "cockatiel";
import type { Config } from "./config.js";
import type { FieldError } from "./problems.js";
import { isDateTime } from "./query.js";
import type { Filter } from "./query.js";

// Client of the audit service behind the gateway's public address. A page is one GET /v1/audit with the caller's own
// bearer token, so the tenant and the role are checked where they always are (audit and the gateway) and no database
// is ever in reach of the function.
//
// Around every page, as in the services: a timeout, a retry with exponential backoff that respects Retry-After, and a
// circuit breaker. GET is safe to repeat, but a repeat only helps after an outage (network, page timeout, 502, 503,
// 504); a wrong token, a missing role or a bad filter gets the same answer every time and is asked once, and so is a
// 503 about the caller's organization alone. A 429 is neither: nothing is broken, the page has to wait for its turn.

/** An entry as audit sends it (AuditEntry in contracts/audit.openapi.yaml), required fields checked, unknown ones kept. */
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
  /** Epoch milliseconds at which the export ends. No wait is started that could still run then. */
  deadlineAt?: number;
}

export interface PageSource {
  /** Rejects with one of the Upstream errors below, a broken-circuit error, or whatever aborted `signal`. */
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
    readonly wwwAuthenticate?: string,
  ) {
    super(`The audit service answered ${status}`);
  }
}

/**
 * The gateway takes only so many requests a second from one address, and all exports of an instance share one: 429. Other
 * pages went through, so it is no outage and never counts for the breaker.
 */
export class UpstreamBusy extends UpstreamError {
  constructor(readonly retryAfterMs?: number) {
    super("The audit service takes no more requests at the moment (429)");
  }
}

// 503 codes of GET /v1/audit about one organization, not about the service: `tenant_not_ready` (the organization's
// log does not exist yet). `identity_provider_unavailable` is no such code: while the keys cannot be fetched, no
// organization's token can be checked.
const ORGANIZATION_SCOPED = new Set(["tenant_not_ready"]);

/** Audit cannot be used right now: the network failed, a page took too long, or it answered 502, 503 or 504. */
export class UpstreamTransient extends UpstreamError {
  constructor(
    readonly reason: "network" | "timeout" | "status",
    readonly status?: number,
    readonly retryAfterMs?: number,
    /** The problem code of the answer, when it had a well-formed one. */
    readonly code?: string,
  ) {
    super(`The audit service is not reachable (${status === undefined ? reason : `${reason} ${status}`})`);
  }

  /** A 503 about the caller's organization alone: the service itself answers, so it is no outage. */
  get organizationScoped(): boolean {
    return this.status === 503 && this.code !== undefined && ORGANIZATION_SCOPED.has(this.code);
  }
}

/**
 * What says the audit service itself is down or too slow. The breaker is shared by every organization's exports, so it
 * counts nothing else; and a wait for one organization's log would hold the instance for seconds, so the caller gets the
 * Retry-After instead of a retry.
 */
const isOutage = (error: unknown): error is UpstreamTransient => error instanceof UpstreamTransient && !error.organizationScoped;

/** A redirect, or a 200 whose body is not an audit page. */
export class UpstreamBadResponse extends UpstreamError {}

export interface UpstreamOptions {
  /** The gateway's public address, with its path prefix if it has one and no trailing slash. */
  baseUrl: string;
  pageTimeoutMs: number;
  /** Tries after the first one. */
  retries: number;
  /** First backoff wait; it doubles with every try. */
  retryBaseMs: number;
  /** Longest backoff wait before jitter, and the longest Retry-After that is waited for. */
  retryMaxMs: number;
  /** Outages in a row that open the breaker, and how long it then refuses calls. */
  breakerThreshold: number;
  breakerResetMs: number;
  fetchFn?: typeof fetch;
  random?: () => number;
}

/** The options the app settings ask for. */
export const upstreamOptionsOf = (config: Config): UpstreamOptions => ({
  baseUrl: config.auditApiBaseUrl,
  pageTimeoutMs: config.pageTimeoutMs,
  retries: config.retries,
  retryBaseMs: config.retryBaseMs,
  retryMaxMs: config.retryMaxMs,
  breakerThreshold: config.breakerThreshold,
  breakerResetMs: config.breakerResetMs,
});

/** Share of a backoff wait that is added at random, so retries of many exports do not arrive together. */
const JITTER = 0.25;

/** The longest wait for a turn that nobody asked for. The limit is one of requests a second, so more would only idle. */
const TURN_MAX_MS = 2_000;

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

const HASH = /^[0-9a-f]{64}$/;
const isText = (value: unknown): boolean => typeof value === "string";
const isTextOrNull = (value: unknown): boolean => value === null || typeof value === "string";
const isTime = (value: unknown): boolean => typeof value === "string" && isDateTime(value);
const isHash = (value: unknown): boolean => typeof value === "string" && HASH.test(value);

// The required fields of AuditEntry and what each holds. Without this a broken entry would become a row of empty
// cells in a file answered 200. `payload` is any JSON value, null included, but it has to be there.
const ENTRY_FIELDS: ReadonlyArray<readonly [string, (value: unknown) => boolean]> = [
  ["seq", (value) => Number.isSafeInteger(value) && (value as number) >= 1],
  ["eventId", isText],
  ["eventType", isText],
  ["source", isText],
  ["subject", isText],
  ["actor", isTextOrNull],
  ["occurredAt", isTime],
  ["recordedAt", isTime],
  ["correlationId", isTextOrNull],
  ["causationId", isTextOrNull],
  ["payload", () => true],
  ["prevHash", isHash],
  ["hash", isHash],
];

/** The first required field the entry lacks or holds in a wrong form; undefined for a sound entry. */
const faultOf = (entry: Record<string, unknown>): string | undefined =>
  ENTRY_FIELDS.find(([field, holds]) => !Object.hasOwn(entry, field) || !holds(entry[field]))?.[0];

function readPage(text: string): AuditPage {
  const body = parseJson(text);
  if (body === undefined) throw new UpstreamBadResponse("The audit service sent a body that is not JSON");
  const { items, nextCursor }: Record<string, unknown> = isRecord(body) ? body : {};
  const cursorOk = nextCursor === null || (typeof nextCursor === "string" && nextCursor !== "");
  if (!Array.isArray(items) || !items.every(isRecord) || !cursorOk) {
    throw new UpstreamBadResponse("The audit service sent a page that does not match its contract");
  }
  for (const entry of items) {
    const fault = faultOf(entry);
    if (fault !== undefined) throw new UpstreamBadResponse(`The audit service sent an entry without a valid ${fault}`);
  }
  return { items, nextCursor };
}

export class UpstreamClient implements PageSource {
  private readonly fetchFn: typeof fetch;
  private readonly random: () => number;
  // One breaker for all exports of the process: an audit service that is down is noticed once, not once per caller.
  private readonly breaker;
  private readonly pageTimeout;

  constructor(private readonly options: UpstreamOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.random = options.random ?? Math.random;
    this.breaker = circuitBreaker(handleWhen(isOutage), {
      halfOpenAfter: options.breakerResetMs,
      breaker: new ConsecutiveBreaker(options.breakerThreshold),
    });
    // Cooperative: the timer only aborts the page's signal, and attempt() tells whose abort it was. The aggressive
    // strategy rejects on any abort, the export's own deadline included, and the breaker would book that export as an
    // outage of the audit service for every other tenant on the instance.
    this.pageTimeout = timeout(options.pageTimeoutMs, TimeoutStrategy.Cooperative);
  }

  /** `signal` ends the whole export (its deadline, or the caller gone); each try gets its own timeout on top. */
  async fetchPage(request: PageRequest, signal: AbortSignal): Promise<AuditPage> {
    // As often as the deadline allows: giving up after a few tries ended every one of eight exports at once.
    const turns = retry(handleWhen((error) => error instanceof UpstreamBusy && this.mayWait(error, request, signal)), {
      backoff: new DelegateBackoff<IRetryBackoffContext<unknown>>((context) => this.waitForTurn(context)),
    });
    const retries = retry(handleWhen((error) => this.worthRetrying(error, request, signal)), {
      maxAttempts: this.options.retries,
      backoff: new DelegateBackoff<IRetryBackoffContext<unknown>>((context) => this.waitBefore(context)),
    });
    // The breaker sits inside the retry, so it counts every try: one export is enough to notice an outage.
    return wrap(turns, retries, this.breaker, this.pageTimeout).execute((page) => this.attempt(request, page.signal, signal), signal);
  }

  private worthRetrying(error: unknown, request: PageRequest, exportSignal: AbortSignal): boolean {
    return isOutage(error) && this.mayWait(error, request, exportSignal);
  }

  private mayWait({ retryAfterMs = 0 }: UpstreamTransient | UpstreamBusy, request: PageRequest, exportSignal: AbortSignal): boolean {
    if (exportSignal.aborted) return false;
    // A longer Retry-After than the longest wait is not waited for; the failure goes back with it.
    if (retryAfterMs > this.options.retryMaxMs) return false;
    // The backoff timer cannot be cancelled, so a wait that might outlast the export is never started.
    return request.deadlineAt === undefined || Date.now() + this.options.retryMaxMs * (1 + JITTER) < request.deadlineAt;
  }

  /** From half of the backoff to all of it: the exports that were refused together must not come back together. */
  private waitForTurn(context: IRetryBackoffContext<unknown>): number {
    const backoff = Math.min(TURN_MAX_MS, this.options.retryMaxMs, this.options.retryBaseMs * 2 ** (context.attempt - 1));
    const failure = "error" in context.result ? context.result.error : undefined;
    const asked = failure instanceof UpstreamBusy ? (failure.retryAfterMs ?? 0) : 0;
    return asked + backoff * (0.5 + 0.5 * this.random());
  }

  /** Exponential backoff with jitter, and never shorter than the Retry-After of the failed try. */
  private waitBefore(context: IRetryBackoffContext<unknown>): number {
    const backoff = Math.min(this.options.retryMaxMs, this.options.retryBaseMs * 2 ** (context.attempt - 1));
    const failure = "error" in context.result ? context.result.error : undefined;
    const asked = failure instanceof UpstreamTransient ? (failure.retryAfterMs ?? 0) : 0;
    return Math.max(backoff * (1 + JITTER * this.random()), asked);
  }

  private async attempt(request: PageRequest, signal: AbortSignal, exportSignal: AbortSignal): Promise<AuditPage> {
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
      // The export itself ended: nobody's failure, so it is passed on as it is, neither retried nor counted.
      if (exportSignal.aborted) throw error;
      // Otherwise only the page timeout can have aborted the request.
      throw new UpstreamTransient(signal.aborted ? "timeout" : "network");
    }

    const { status, headers } = response;
    if (status === 200) return readPage(text);
    const retryAfterMs = parseRetryAfter(headers.get("retry-after"), Date.now());
    if (status === 502 || status === 503 || status === 504) throw new UpstreamTransient("status", status, retryAfterMs, readProblem(text).code);
    if (status === 429) throw new UpstreamBusy(retryAfterMs);
    if (status >= 300 && status < 400) throw new UpstreamBadResponse(`The audit service answered a redirect (${status})`);
    throw new UpstreamRejected(status, readProblem(text), headers.get("www-authenticate") ?? undefined);
  }
}

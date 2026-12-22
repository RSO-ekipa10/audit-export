import { createHash } from "node:crypto";
import { STATUS_CODES } from "node:http";
import { auditContract } from "./contracts.js";

// A stand-in for the audit service behind the fetch the client uses. It behaves as contracts/audit.openapi.yaml says:
// entries newest first, a cursor on `seq`, every filter, a 401 for any token but its own. Each request it gets and each
// answer it gives is held against the contract; what does not fit lands in `violations`, and the harness fails the
// test for it.

export type Entry = Record<string, unknown>;

export interface Call {
  url: URL;
  headers: Headers;
  signal: AbortSignal | undefined;
  redirect: RequestInit["redirect"];
}

/** What happens to one call: a Response, a throw, or undefined to answer the way the service would. */
export type Responder = (call: Call) => Response | undefined | Promise<Response | undefined>;

const PATH = "/v1/audit";
const GENESIS_HASH = "0".repeat(64);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const seqOf = (entry: Entry): number => entry["seq"] as number;

/**
 * `count` entries, newest first (seq `count` down to 1), each valid against AuditEntry. Entry `seq` occurred `seq`
 * seconds after 2026-03-01T00:00:00Z; even ones are market events, odd ones deposits.
 */
export function makeEntries(count: number): Entry[] {
  const entries: Entry[] = [];
  for (let seq = count; seq >= 1; seq -= 1) {
    const market = seq % 2 === 0;
    const occurredAt = Date.UTC(2026, 2, 1, 0, 0, seq);
    entries.push({
      seq,
      eventId: `evt-${seq}`,
      eventType: market ? "si.chance.markets.MarketOpened.v1" : "si.chance.payments.DepositSucceeded.v1",
      source: market ? "/chance/markets" : "/chance/payments",
      subject: `${market ? "market" : "deposit"}-${seq % 5}`,
      actor: seq % 4 === 0 ? null : `user-${seq % 4}`,
      occurredAt: new Date(occurredAt).toISOString(),
      recordedAt: new Date(occurredAt + 250).toISOString(),
      correlationId: seq % 6 === 0 ? null : `op-${seq % 6}`,
      causationId: market ? `req-${seq}` : null,
      payload: { reference: `ref-${seq}`, amount: seq * 100 },
      prevHash: seq === 1 ? GENESIS_HASH : sha256(String(seq - 1)),
      hash: sha256(String(seq)),
    });
  }
  return entries;
}

export function problemBody(status: number, code: string, detail: string): Record<string, unknown> {
  return {
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: PATH,
    code,
  };
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string>): Response {
  const type = status < 400 ? "application/json" : "application/problem+json";
  return new Response(JSON.stringify(body), { status, headers: { "content-type": type, ...headers } });
}

// Responders for the script of a fake. Each call gets a fresh Response: a body can be read only once.

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): Responder => () => jsonResponse(status, body, headers);

export const problem = (status: number, code: string, detail = "scripted", headers: Record<string, string> = {}): Responder =>
  json(status, problemBody(status, code, detail), headers);

export const raw = (status: number, body: string | null, headers: Record<string, string> = {}): Responder => () => new Response(body, { status, headers });

/** Answers the way the service would; a placeholder in a script before the call that matters. */
export const pass: Responder = () => undefined;

/** Never answers; ends like a real fetch when the caller aborts. */
export const hang: Responder = ({ signal }) =>
  new Promise<Response>((_resolve, reject) => {
    const stop = (): void => reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });

export const networkError: Responder = () => {
  throw new TypeError("fetch failed");
};

const encodeCursor = (seq: number): string => Buffer.from(`seq:${seq}`).toString("base64url");

/** The seq a cursor stands for, or undefined when the fake never handed it out. */
function decodeCursor(cursor: string): number | undefined {
  const match = /^seq:(\d+)$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  return match ? Number(match[1]) : undefined;
}

export class FakeAudit {
  readonly calls: Call[] = [];
  /** Requests the contract does not allow and answers that do not match it. */
  readonly violations: string[] = [];
  private readonly script: Responder[] = [];

  constructor(
    private readonly entries: readonly Entry[],
    private readonly token: string,
  ) {}

  /** Scripts the next calls, one responder each. Calls past the end of the script are answered normally. */
  respondWith(...responders: Responder[]): void {
    this.script.push(...responders);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const call: Call = { url, headers: new Headers(init?.headers), signal: init?.signal ?? undefined, redirect: init?.redirect };
    this.calls.push(call);
    return (await this.script.shift()?.(call)) ?? this.serve(call);
  };

  private answer(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    if (auditContract.answers(PATH, "GET", status)) {
      for (const error of auditContract.bodyErrors(PATH, "GET", status, body)) this.violations.push(`answer ${status}: ${error}`);
    }
    return jsonResponse(status, body, headers);
  }

  private matching(query: URLSearchParams): Entry[] {
    const types = query.getAll("type").flatMap((value) => value.split(",").map((part) => part.trim())).filter((type) => type !== "");
    const from = query.get("from");
    const to = query.get("to");
    return this.entries.filter((entry) => {
      const occurredAt = Date.parse(entry["occurredAt"] as string);
      if (types.length > 0 && !types.includes(entry["eventType"] as string)) return false;
      if (from !== null && occurredAt < Date.parse(from)) return false;
      if (to !== null && occurredAt > Date.parse(to)) return false;
      return ["correlationId", "actor", "subject"].every((name) => !query.has(name) || entry[name] === query.get(name));
    });
  }

  private serve(call: Call): Response {
    const query = call.url.searchParams;
    if (call.url.pathname !== PATH) {
      this.violations.push(`request: ${call.url.pathname} is not ${PATH}`);
      return this.answer(404, problemBody(404, "not_found", "No such resource"));
    }
    for (const error of auditContract.queryErrors(PATH, "GET", query)) this.violations.push(`request: ${error}`);
    if (call.headers.get("authorization") !== `Bearer ${this.token}`) {
      return this.answer(401, problemBody(401, "unauthorized", "A valid bearer token is required"), { "www-authenticate": "Bearer" });
    }

    const cursor = query.get("cursor");
    const before = cursor === null ? Number.POSITIVE_INFINITY : decodeCursor(cursor);
    if (before === undefined) {
      const body = { ...problemBody(400, "validation_failed", "The request is invalid"), errors: [{ field: "cursor", message: "is not a cursor this API returned" }] };
      return this.answer(400, body);
    }
    const limit = Number(query.get("limit") ?? 50);
    const older = this.matching(query).filter((entry) => seqOf(entry) < before);
    const items = older.slice(0, limit);
    const last = items.at(-1);
    return this.answer(200, { items, nextCursor: last !== undefined && older.length > items.length ? encodeCursor(seqOf(last)) : null });
  }
}

/** An unsigned token in the shape of a JWT, with one organization as the identity provider writes it. */
export function makeToken(claims: Record<string, unknown> = { organization: { "acme-co": { groups: ["/tenant-admin"] } } }): string {
  const encode = (part: unknown): string => Buffer.from(JSON.stringify(part)).toString("base64url");
  return [encode({ alg: "none", typ: "JWT" }), encode(claims), "unsigned"].join(".");
}

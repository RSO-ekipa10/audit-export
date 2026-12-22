import type { Config } from "../../src/config.js";
import { handleExport } from "../../src/export.js";
import type { HttpResult } from "../../src/problems.js";
import { hang, json, networkError, pass, problem, raw } from "./fake-audit.js";
import type { Responder } from "./fake-audit.js";
import { EXPORT_PATH, TOKEN, setup } from "./harness.js";

// Every kind of answer an export can end with, each played through the harness. The tests of the flow and the test
// of the endpoint's contract run the same list, so an answer that is added here is held against both.

export interface Scenario {
  name: string;
  status: number;
  /** The code of the problem; a file has none. */
  code?: string;
  /** The Retry-After the answer must carry, when it must carry one. */
  retryAfter?: string;
  run(): Promise<HttpResult>;
}

interface Script {
  /** What the audit service does, call by call; past the script it answers normally. */
  audit?: Responder[];
  config?: Partial<Config>;
  query?: string;
  authorization?: string | null;
  entries?: number;
  retryAfter?: string;
}

/** One export against a fake audit service that never retries unless the script says so. */
function scenario(name: string, status: number, code: string | undefined, script: Script = {}): Scenario {
  const run = (): Promise<HttpResult> => {
    const t = setup({ entries: script.entries ?? 5, config: { retries: 0, ...script.config } });
    t.audit.respondWith(...(script.audit ?? []));
    return t.run(script.query, script.authorization === undefined ? {} : { authorization: script.authorization });
  };
  return { name, status, run, ...(code === undefined ? {} : { code }), ...(script.retryAfter === undefined ? {} : { retryAfter: script.retryAfter }) };
}

export const files: Scenario[] = [
  scenario("a CSV file", 200, undefined),
  scenario("a JSON Lines file", 200, undefined, { query: "format=jsonl" }),
  scenario("a file of an empty log", 200, undefined, { entries: 0 }),
  scenario("a file cut at the row cap", 200, undefined, { config: { maxRows: 3 }, query: "format=jsonl" }),
];

export const refusals: Scenario[] = [
  scenario("a request without a bearer token", 401, "unauthorized", { authorization: null }),
  scenario("a query that is not allowed", 400, "validation_failed", { query: "format=xml&limit=5" }),
  scenario("filters the audit service refuses", 400, "validation_failed", {
    audit: [json(400, { code: "validation_failed", detail: "from must not be after to", errors: [{ field: "from", message: "must not be after to" }] })],
  }),
  scenario("a token the audit service does not accept", 401, "unauthorized", {
    audit: [problem(401, "unauthorized", "The token has expired", { "www-authenticate": 'Bearer error="invalid_token"' })],
  }),
  scenario("a token without the tenant-admin role", 403, "forbidden", { audit: [problem(403, "forbidden")] }),
  scenario("a 404 of the audit service", 404, "not_found", { audit: [problem(404, "not_found")] }),
];

export const outages: Scenario[] = [
  scenario("a 503 with Retry-After", 503, "upstream_unavailable", {
    audit: [problem(503, "identity_provider_unavailable", "later", { "retry-after": "5" })],
    retryAfter: "5",
  }),
  scenario("a 503 without one", 503, "upstream_unavailable", { audit: [raw(503, "no available server")] }),
  scenario("a 503 about the caller's tenant alone", 503, "upstream_unavailable", {
    audit: [problem(503, "tenant_not_ready", "later", { "retry-after": "5" })],
    retryAfter: "5",
  }),
  scenario("a 502", 502, "upstream_failed", { audit: [problem(502, "bad_gateway")] }),
  scenario("a 504 with Retry-After", 502, "upstream_failed", { audit: [problem(504, "gateway_timeout", "later", { "retry-after": "2" })], retryAfter: "2" }),
  scenario("a 429", 503, "upstream_busy", { audit: [problem(429, "too_many_requests", "slow down", { "retry-after": "3" })], retryAfter: "3" }),
  scenario("a status the export cannot use", 502, "upstream_unexpected_status", { audit: [problem(500, "internal_error")] }),
  scenario("a 200 that is no page", 502, "upstream_bad_response", { audit: [json(200, { unexpected: true })] }),
  scenario("an entry on a later page that breaks the contract", 502, "upstream_bad_response", {
    entries: 250,
    audit: [pass, json(200, { items: [{ seq: 150, eventType: "si.chance.markets.MarketOpened.v1" }], nextCursor: null })],
  }),
  scenario("a redirect", 502, "upstream_bad_response", { audit: [raw(307, null, { location: "http://elsewhere.example" })] }),
  scenario("a cursor the audit service refuses on a later page", 502, "upstream_bad_response", {
    entries: 250,
    audit: [pass, problem(400, "validation_failed")],
  }),
  scenario("a network error", 502, "upstream_unreachable", { audit: [networkError] }),
  scenario("a page that does not answer in time", 502, "upstream_timeout", { audit: [hang], config: { pageTimeoutMs: 15 } }),
  scenario("an export that runs into its deadline", 504, "export_deadline_exceeded", {
    entries: 250,
    audit: [pass, hang],
    config: { deadlineMs: 40, pageTimeoutMs: 60_000 },
  }),
  {
    name: "an open circuit",
    status: 503,
    code: "upstream_circuit_open",
    retryAfter: "30",
    run: async () => {
      const t = setup({ entries: 5, config: { retries: 0, breakerThreshold: 1, breakerResetMs: 29_500 } });
      t.audit.respondWith(problem(502, "bad_gateway"));
      await t.run();
      return t.run();
    },
  },
  {
    name: "one export more than the instance takes",
    status: 503,
    code: "overloaded",
    retryAfter: "10",
    run: async () => {
      const t = setup({ entries: 5, config: { retries: 0, concurrency: 1, deadlineMs: 40, pageTimeoutMs: 60_000 } });
      t.audit.respondWith(hang);
      const first = t.run();
      const refused = await t.run();
      await first;
      return refused;
    },
  },
  {
    name: "something unexpected",
    status: 500,
    code: "internal_error",
    run: () => {
      const { deps } = setup();
      const request = { path: EXPORT_PATH, query: new URLSearchParams(), authorization: `Bearer ${TOKEN}`, correlationId: null };
      return handleExport(request, { ...deps, source: { fetchPage: () => Promise.reject(new Error("boom")) } });
    },
  },
];

export const scenarios: Scenario[] = [...files, ...refusals, ...outages];

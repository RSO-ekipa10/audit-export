import { HttpRequest, InvocationContext } from "@azure/functions";
import type { HttpResponseInit } from "@azure/functions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHandler } from "../src/handler.js";
import { exportContract } from "./support/contracts.js";
import { problem } from "./support/fake-audit.js";
import { EXPORT_PATH, NOW, TOKEN, setup } from "./support/harness.js";

// The adapter runs with the real request and context classes of the Functions library; only the host around them is
// missing.

const ADDRESS = `http://localhost:7071${EXPORT_PATH}`;
const env = { AUDIT_API_BASE_URL: "http://gateway.test", UPSTREAM_RETRIES: "0", EXPORT_CSV_BOM: "false" };
const bodyOf = (response: HttpResponseInit): string => response.body as string;

/** A context that keeps what is logged through it, as [level, message, data]. */
function invocation(): { context: InvocationContext; logged: unknown[][] } {
  const logged: unknown[][] = [];
  const context = new InvocationContext({ functionName: "auditExport", logHandler: (level, ...args) => void logged.push([level, ...args]) });
  return { context, logged };
}

function get(query = "", headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }): HttpRequest {
  const url = `${ADDRESS}${query}`;
  // The host passes the query as a map as well, with a repeated parameter joined into one value.
  const joined: Record<string, string> = {};
  for (const [name, value] of new URL(url).searchParams) joined[name] = name in joined ? `${joined[name]},${value}` : value;
  return new HttpRequest({ method: "GET", url, headers, query: joined });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the Functions adapter", () => {
  it("answers an export through the request and the context of the host", async () => {
    const { audit } = setup({ entries: 3 });
    const { context, logged } = invocation();
    const handler = createHandler({ env, fetchFn: audit.fetch, now: () => NOW });

    const response = await handler(get("?format=jsonl&actor=user-1"), context);

    expect(response.status).toBe(200);
    expect(response.headers).toMatchObject({
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": 'attachment; filename="audit-acme-co-2026-03-11.jsonl"',
      "x-export-rows": "1",
    });
    expect(JSON.parse(bodyOf(response))).toMatchObject({ seq: 1, actor: "user-1" });
    expect(logged).toEqual([["information", "Audit export finished", expect.objectContaining({ rows: 1, format: "jsonl", filters: ["actor"] })]]);
  });

  it("sends a repeated parameter on as it came, not joined the way the host's query map has it", async () => {
    const { audit } = setup({ entries: 4 });
    const handler = createHandler({ env, fetchFn: audit.fetch });
    const request = get("?type=si.chance.markets.MarketOpened.v1&type=si.chance.payments.DepositSucceeded.v1");
    expect(request.query.getAll("type")).toHaveLength(1);

    const response = await handler(request, invocation().context);

    expect(response.headers).toMatchObject({ "x-export-rows": "4" });
    expect(audit.calls[0]?.url.searchParams.getAll("type")).toEqual(["si.chance.markets.MarketOpened.v1", "si.chance.payments.DepositSucceeded.v1"]);
  });

  it("takes the token and the correlation id from the headers of the request", async () => {
    const { audit } = setup({ entries: 3 });
    const handler = createHandler({ env, fetchFn: audit.fetch });

    const response = await handler(get("", { Authorization: `Bearer ${TOKEN}`, "X-Correlation-Id": "req-5" }), invocation().context);

    expect(response.status).toBe(200);
    expect(response.headers).toMatchObject({ "x-correlation-id": "req-5", "x-export-rows": "3" });
    expect(bodyOf(response).split("\r\n")).toHaveLength(5);
    expect(audit.calls[0]?.headers.get("x-correlation-id")).toBe("req-5");
  });

  it("gives a problem the path of the request as its instance, and logs a refusal as a warning", async () => {
    const { audit } = setup();
    const { context, logged } = invocation();
    const handler = createHandler({ env, fetchFn: audit.fetch, newId: () => "id-1" });

    const refused = await handler(get("?x=1"), context);
    const unauthorized = await handler(get("", {}), context);

    expect(refused.status).toBe(400);
    expect(JSON.parse(bodyOf(refused))).toMatchObject({ instance: EXPORT_PATH, code: "validation_failed" });
    expect(unauthorized.status).toBe(401);
    expect(audit.calls).toHaveLength(0);
    expect(logged).toEqual([
      ["warning", "Audit export refused", { correlationId: "id-1", status: 400, code: "validation_failed" }],
      ["warning", "Audit export refused", { correlationId: "id-1", status: 401, code: "unauthorized" }],
    ]);
  });

  it("answers 500 `misconfigured` while the app settings are wrong, naming the setting in the log and a value nowhere", async () => {
    const { audit } = setup({ entries: 1 });
    const { context, logged } = invocation();
    const settings: Record<string, string | undefined> = { ...env, AUDIT_API_BASE_URL: "ftp://internal-host-name", EXPORT_MAX_ROWS: "0" };
    const handler = createHandler({ env: settings, fetchFn: audit.fetch, newId: () => "id-1" });

    const response = await handler(get(), context);

    expect(response.status).toBe(500);
    expect(JSON.parse(bodyOf(response))).toMatchObject({ code: "misconfigured", detail: "The export is not configured", instance: EXPORT_PATH });
    expect(exportContract.headerErrors(EXPORT_PATH, "GET", 500, response.headers as Record<string, string>)).toEqual([]);
    expect(exportContract.bodyErrors(EXPORT_PATH, "GET", 500, JSON.parse(bodyOf(response)))).toEqual([]);
    expect(response.headers).toMatchObject({ "x-correlation-id": "id-1" });
    expect(logged).toEqual([["error", "The function is not configured", { detail: expect.stringMatching(/AUDIT_API_BASE_URL.*EXPORT_MAX_ROWS/) }]]);
    expect(JSON.stringify([response, logged])).not.toContain("internal-host-name");

    settings["AUDIT_API_BASE_URL"] = "http://gateway.test";
    settings["EXPORT_MAX_ROWS"] = "10";
    expect((await handler(get(), context)).status).toBe(200);
  });

  it("reads the settings once", async () => {
    const { audit } = setup({ entries: 1 });
    const settings: Record<string, string | undefined> = { ...env };
    const handler = createHandler({ env: settings, fetchFn: audit.fetch });
    expect((await handler(get(), invocation().context)).status).toBe(200);

    settings["AUDIT_API_BASE_URL"] = undefined;

    expect((await handler(get(), invocation().context)).status).toBe(200);
  });

  it("keeps one limit for the process, so it counts the exports of all requests", async () => {
    const { audit } = setup({ entries: 1 });
    const handler = createHandler({ env: { ...env, EXPORT_CONCURRENCY: "1" }, fetchFn: audit.fetch });

    const [first, second] = await Promise.all([handler(get(), invocation().context), handler(get(), invocation().context)]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(503);
    expect(JSON.parse(bodyOf(second))).toMatchObject({ code: "overloaded" });
    expect((await handler(get(), invocation().context)).status).toBe(200);
  });

  it("keeps one upstream client for the process, so the circuit breaker spans requests", async () => {
    const { audit } = setup({ entries: 1 });
    const { context, logged } = invocation();
    const handler = createHandler({ env: { ...env, UPSTREAM_BREAKER_THRESHOLD: "1" }, fetchFn: audit.fetch, newId: () => "id-1" });
    audit.respondWith(problem(502, "bad_gateway"));

    const failed = await handler(get(), context);
    const paused = await handler(get(), context);

    expect(JSON.parse(bodyOf(failed))).toMatchObject({ status: 502, code: "upstream_failed" });
    expect(JSON.parse(bodyOf(paused))).toMatchObject({ status: 503, code: "upstream_circuit_open" });
    expect(paused.headers).toMatchObject({ "retry-after": "30" });
    expect(audit.calls).toHaveLength(1);
    expect(logged.map(([level]) => level)).toEqual(["error", "error"]);
  });

  it("reads the environment of the process when it is given no settings", async () => {
    vi.stubEnv("AUDIT_API_BASE_URL", "");
    const { context, logged } = invocation();

    const response = await createHandler()(get(), context);

    expect(response.status).toBe(500);
    expect(JSON.parse(bodyOf(response))).toMatchObject({ code: "misconfigured" });
    expect((response.headers as Record<string, string>)["x-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(logged).toEqual([["error", "The function is not configured", { detail: expect.stringMatching(/AUDIT_API_BASE_URL is required/) }]]);
  });
});

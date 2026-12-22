import { describe, expect, it, vi } from "vitest";
import { CSV_COLUMNS, UTF8_BOM } from "../src/csv.js";
import { handleExport } from "../src/export.js";
import type { Config } from "../src/config.js";
import type { PageSource } from "../src/upstream.js";
import { hang, json, makeToken, networkError, pass, problem, raw } from "./support/fake-audit.js";
import type { Entry } from "./support/fake-audit.js";
import { EXPORT_PATH, TOKEN, jsonLines, problemOf, setup } from "./support/harness.js";
import { outages } from "./support/scenarios.js";

const HEADER = CSV_COLUMNS.join(",");
const csvRecords = (body: string): string[] => body.split("\r\n").slice(0, -1);

describe("a finished export", () => {
  it("is the whole log as CSV, newest first, with the headers of a download", async () => {
    const t = setup({ entries: 250 });
    const result = await t.run();

    expect(result.status).toBe(200);
    expect(result.headers).toEqual({
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="audit-acme-co-2026-03-11.csv"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-correlation-id": "made-1",
      "x-export-rows": "250",
      "x-export-truncated": "false",
      "access-control-expose-headers": "Content-Disposition, X-Correlation-Id, X-Export-Rows, X-Export-Truncated, Retry-After",
    });
    const records = csvRecords(result.body);
    expect(records).toHaveLength(251);
    expect(records[0]).toBe(HEADER);
    expect(records[1]).toMatch(/^250,evt-250,/);
    expect(records[250]).toMatch(/^1,evt-1,/);
    expect(t.audit.calls).toHaveLength(3);
  });

  it("is JSON Lines when asked for, every entry as the audit service sent it", async () => {
    const t = setup({ entries: 120 });
    const result = await t.run("format=jsonl");

    expect(result.status).toBe(200);
    expect(result.headers).toMatchObject({
      "content-type": "application/x-ndjson; charset=utf-8",
      "content-disposition": 'attachment; filename="audit-acme-co-2026-03-11.jsonl"',
      "x-export-rows": "120",
    });
    const entries = jsonLines(result);
    expect(entries).toHaveLength(120);
    expect(entries[0]).toMatchObject({ seq: 120, payload: { reference: "ref-120", amount: 12_000 } });
    expect(Object.keys(entries[0] ?? {})).toHaveLength(13);
  });

  it("starts a CSV file with a byte order mark when the setting says so, and never a JSON Lines file", async () => {
    const t = setup({ entries: 1, config: { csvBom: true } });
    expect((await t.run()).body.startsWith(`${UTF8_BOM}${HEADER}\r\n`)).toBe(true);
    expect((await t.run("format=jsonl")).body.startsWith("{")).toBe(true);
  });

  it("is a valid file for an empty log: only the header, or nothing", async () => {
    const t = setup();
    const csv = await t.run();
    expect(csv).toMatchObject({ status: 200, body: `${HEADER}\r\n` });
    expect(csv.headers).toMatchObject({ "x-export-rows": "0", "x-export-truncated": "false" });
    expect(await t.run("format=jsonl")).toMatchObject({ status: 200, body: "" });
  });

  it("holds only the rows the caller's filters select", async () => {
    const t = setup({ entries: 100 });
    const rows = jsonLines(await t.run("format=jsonl&type=si.chance.markets.MarketOpened.v1&from=2026-03-01T00:00:10Z"));
    expect(rows.map((row) => row.seq)).toEqual(Array.from({ length: 46 }, (_, index) => 100 - 2 * index));
  });

  it.each([
    ["the organization of the token", { organization: { "north-wind": { groups: ["/tenant-admin"] } } }, {}, "audit-north-wind-"],
    ["a cleaned alias, whatever the token holds", { organization: ["../Evil Co"] }, {}, "audit-Evil-Co-"],
    ["a neutral word when the token names no organization", {}, {}, "audit-tenant-"],
    ["the claim the settings point at", { tenant: { alias: "t9" } }, { tenantClaim: "tenant.alias" }, "audit-t9-"],
  ])("is named after %s", async (_name, claims, config: Partial<Config>, start) => {
    const t = setup({ entries: 1, token: makeToken(claims), config });
    expect((await t.run()).headers["content-disposition"]).toBe(`attachment; filename="${start}2026-03-11.csv"`);
  });

  it("neutralises what a spreadsheet would run", async () => {
    const hostile: Entry = {
      seq: 1,
      eventId: "e1",
      eventType: "t",
      source: "/s",
      subject: "=1+1",
      actor: "+cmd",
      occurredAt: "2026-03-01T00:00:00.000Z",
      recordedAt: "2026-03-01T00:00:01.000Z",
      correlationId: null,
      causationId: null,
      payload: -1,
      prevHash: "0".repeat(64),
      hash: "1".repeat(64),
    };
    const [, record] = csvRecords((await setup({ entries: [hostile] }).run()).body);
    expect(record).toContain(",'=1+1,'+cmd,");
    expect(record?.endsWith(",'-1")).toBe(true);
  });
});

describe("the row cap", () => {
  it("cuts the file and says so in two headers and in the file name", async () => {
    const t = setup({ entries: 250, config: { maxRows: 150 } });
    const result = await t.run("format=jsonl");

    expect(result.status).toBe(200);
    expect(result.headers).toMatchObject({
      "x-export-truncated": "true",
      "x-export-rows": "150",
      "content-disposition": 'attachment; filename="audit-acme-co-2026-03-11-truncated.jsonl"',
    });
    const rows = jsonLines(result);
    expect(rows).toHaveLength(150);
    expect([rows[0]?.seq, rows.at(-1)?.seq]).toEqual([250, 101]);
  });

  it("does not call a file truncated when the log ends exactly at the cap", async () => {
    const result = await setup({ entries: 150, config: { maxRows: 150 } }).run();
    expect(result.headers["x-export-truncated"]).toBe("false");
    expect(result.headers["x-export-rows"]).toBe("150");
    expect(result.headers["content-disposition"]).not.toContain("truncated");
  });
});

describe("a caller without a usable bearer token", () => {
  it.each([
    ["no Authorization header", null],
    ["an empty header", ""],
    ["another scheme", "Basic dXNlcjpwYXNz"],
    ["the scheme alone", "Bearer"],
    ["two tokens", "Bearer a.b.c d.e.f"],
    ["a token with a character no token has", 'Bearer abc"def'],
    ["a token of 8193 characters", `Bearer ${"a".repeat(8193)}`],
  ])("gets a 401 and the audit service is never asked: %s", async (_name, authorization) => {
    const t = setup({ entries: 5 });
    const result = await t.run("", { authorization });

    expect(result.status).toBe(401);
    expect(result.headers).toEqual({
      "content-type": "application/problem+json",
      "cache-control": "no-store",
      "www-authenticate": "Bearer",
      "x-correlation-id": "made-1",
      "access-control-expose-headers": "Content-Disposition, X-Correlation-Id, X-Export-Rows, X-Export-Truncated, Retry-After",
    });
    expect(problemOf(result)).toEqual({
      type: "urn:chance:problem:unauthorized",
      title: "Unauthorized",
      status: 401,
      detail: "A bearer token is required: Authorization: Bearer <token>",
      instance: EXPORT_PATH,
      code: "unauthorized",
    });
    expect(t.audit.calls).toHaveLength(0);
  });

  it("is told so before the query is looked at, as the audit service does", async () => {
    const t = setup({ entries: 5 });
    expect((await t.run("limit=5", { authorization: null })).status).toBe(401);
  });
});

describe("the bearer token", () => {
  it("is accepted with the scheme in any case and forwarded exactly", async () => {
    const t = setup({ entries: 5 });
    expect((await t.run("", { authorization: `bearer   ${TOKEN} ` })).status).toBe(200);
    expect(t.audit.calls[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });
});

describe("a query that is not allowed", () => {
  it("gets a 400 that names every field at fault, and the audit service is never asked", async () => {
    const t = setup({ entries: 5 });
    const result = await t.run("format=xml&from=nope&limit=10&type=");

    expect(result.status).toBe(400);
    expect(result.headers["content-type"]).toBe("application/problem+json");
    const body = problemOf(result);
    expect(body).toMatchObject({ type: "urn:chance:problem:validation-failed", title: "Bad Request", status: 400, code: "validation_failed" });
    expect(body["errors"].map((error: { field: string }) => error.field).sort()).toEqual(["format", "from", "limit", "type"]);
    expect(t.audit.calls).toHaveLength(0);
  });
});

describe("a no of the audit service", () => {
  it("is passed on for a 401, with the challenge", async () => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(problem(401, "unauthorized", "The token has expired", { "www-authenticate": 'Bearer error="invalid_token"' }));
    const result = await t.run();

    expect(result.status).toBe(401);
    expect(result.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
    expect(problemOf(result)).toMatchObject({ status: 401, code: "unauthorized", detail: "The token has expired", instance: EXPORT_PATH });
    expect(t.audit.calls).toHaveLength(1);
  });

  it("is passed on for a 403: only a tenant admin may export", async () => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(problem(403, "forbidden", "The role tenant-admin is required"));
    const result = await t.run();
    expect(result.status).toBe(403);
    expect(problemOf(result)).toMatchObject({ status: 403, code: "forbidden", detail: "The role tenant-admin is required" });
  });

  it("is passed on for a 404", async () => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(problem(404, "not_found", "No such resource"));
    expect(problemOf(await t.run())).toMatchObject({ status: 404, code: "not_found", detail: "No such resource" });
  });

  it("is passed on for a 400 of the first page, with the fields the audit service named", async () => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(json(400, { status: 400, code: "validation_failed", detail: "from must not be after to", errors: [{ field: "from", message: "must not be after to" }] }));
    const result = await t.run("from=2026-03-02T00:00:00Z&to=2026-03-01T00:00:00Z");
    expect(result.status).toBe(400);
    expect(problemOf(result)).toMatchObject({ code: "validation_failed", errors: [{ field: "from", message: "must not be after to" }] });
  });

  it.each([
    [400, "validation_failed", /refused the filters/],
    [401, "unauthorized", /not accepted/],
    [403, "forbidden", /tenant-admin/],
    [404, "not_found", /found nothing/],
  ])("gets a plain text of its own when a %i comes without a usable body", async (status, code, detail) => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(raw(status, ""));
    const result = await t.run();
    expect(result.status).toBe(status);
    expect(problemOf(result)).toMatchObject({ status, code, detail: expect.stringMatching(detail) });
    expect(result.headers["www-authenticate"]).toBe(status === 401 ? "Bearer" : undefined);
  });
});

describe("an audit service that cannot be used", () => {
  it.each(outages)("is a problem of the export's own for $name", async (scenario) => {
    const { status, code = "", retryAfter } = scenario;
    const result = await scenario.run();

    expect(result.status).toBe(status);
    expect(result.headers["content-type"]).toBe("application/problem+json");
    expect(result.headers["retry-after"]).toBe(retryAfter);
    expect(result.headers["content-disposition"]).toBeUndefined();
    expect(problemOf(result)).toMatchObject({ type: `urn:chance:problem:${code.replaceAll("_", "-")}`, status, code, instance: EXPORT_PATH });
  });

  it("is asked again before the export gives up", async () => {
    const t = setup({ entries: 5, config: { retries: 1 } });
    t.audit.respondWith(networkError, networkError);
    expect(problemOf(await t.run())).toMatchObject({ status: 502, code: "upstream_unreachable" });
    expect(t.audit.calls).toHaveLength(2);
  });

  it("is not blamed for a tenant whose log is not there yet: that export gets a 503 at once, the others go on", async () => {
    const t = setup({ entries: 5, config: { retries: 2, retryMaxMs: 10_000, breakerThreshold: 2 } });
    const notReady = problem(503, "tenant_not_ready", "The tenant is not ready yet, try again shortly", { "retry-after": "5" });
    t.audit.respondWith(notReady, notReady);

    for (let run = 0; run < 2; run += 1) {
      const result = await t.run();
      expect(result.status).toBe(503);
      expect(result.headers["retry-after"]).toBe("5");
      expect(problemOf(result)).toMatchObject({ code: "upstream_unavailable", detail: "The audit log of this tenant is not ready yet; try again shortly" });
    }

    expect((await t.run()).status).toBe(200);
    expect(t.audit.calls).toHaveLength(3);
  });

  it("is left alone while the circuit is open: a 503 with Retry-After, and no request", async () => {
    const t = setup({ entries: 5, config: { retries: 0, breakerThreshold: 2, breakerResetMs: 29_500 } });
    t.audit.respondWith(problem(502, "bad_gateway"), problem(502, "bad_gateway"));
    await t.run();
    await t.run();

    const result = await t.run();

    expect(result.status).toBe(503);
    expect(result.headers["retry-after"]).toBe("30");
    expect(problemOf(result)).toMatchObject({ status: 503, code: "upstream_circuit_open" });
    expect(t.audit.calls).toHaveLength(2);
  });
});

describe("the limit on exports at once", () => {
  /** Two places, both taken by exports whose first page is held back; `release` answers those pages as usual. */
  async function full() {
    const t = setup({ entries: 3, config: { retries: 0, concurrency: 2, breakerThreshold: 1 } });
    let release: () => void = () => undefined;
    const released = new Promise<undefined>((resolve) => (release = () => resolve(undefined)));
    t.audit.respondWith(() => released, () => released);
    const running = [t.run(), t.run()];
    await vi.waitFor(() => expect(t.audit.calls).toHaveLength(2));
    return { ...t, running, release };
  }

  it("refuses one more at once: a 503 with Retry-After, without asking the audit service", async () => {
    const t = await full();
    const refused = await t.run();

    expect(refused.status).toBe(503);
    expect(refused.headers["retry-after"]).toBe("10");
    expect(problemOf(refused)).toMatchObject({ code: "overloaded" });
    expect(t.audit.calls).toHaveLength(2);

    // The two go on, the refusal has not opened the circuit, and their places come back.
    t.release();
    expect((await Promise.all(t.running)).map((result) => result.status)).toEqual([200, 200]);
    expect((await Promise.all([t.run(), t.run()])).map((result) => result.status)).toEqual([200, 200]);
  });

  it("still tells a caller what is wrong with the request, which takes no place", async () => {
    const t = await full();
    expect((await t.run("", { authorization: null })).status).toBe(401);
    expect((await t.run("format=xml")).status).toBe(400);
    t.release();
    await Promise.all(t.running);
  });

  it("gives the place of a failed export back, and that of one that ran into its deadline", async () => {
    const t = setup({ entries: 3, config: { retries: 0, concurrency: 1, deadlineMs: 1000, pageTimeoutMs: 60_000 } });
    t.audit.respondWith(problem(403, "forbidden"), hang);

    expect((await t.run()).status).toBe(403);
    expect((await t.run()).status).toBe(504);
    expect((await t.run()).status).toBe(200);
  });
});

describe("an export that cannot be finished", () => {
  it("is never half a file: a failure on a later page is a problem, not a 200", async () => {
    const t = setup({ entries: 250, config: { retries: 0 } });
    t.audit.respondWith(pass, problem(503, "tenant_not_ready"));
    const result = await t.run();

    expect(result.status).toBe(503);
    expect(result.headers["content-type"]).toBe("application/problem+json");
    expect(result.headers["content-disposition"]).toBeUndefined();
    expect(result.headers["x-export-rows"]).toBeUndefined();
    expect(result.body).not.toContain("evt-");
  });

  it("is a 504 when the deadline passes, with a hint how to make the export smaller", async () => {
    const t = setup({ entries: 250, config: { deadlineMs: 40, pageTimeoutMs: 60_000 } });
    t.audit.respondWith(pass, hang);
    const result = await t.run();

    expect(result.status).toBe(504);
    expect(problemOf(result)).toMatchObject({ code: "export_deadline_exceeded", detail: expect.stringMatching(/Narrow it with from, to or type/) });
    expect(result.headers["content-disposition"]).toBeUndefined();
  });

  it("is a 500 without any detail when something unexpected breaks", async () => {
    const t = setup({ entries: 1 });
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- not everything that rejects is an Error
    const broken = (reason: unknown): PageSource => ({ fetchPage: () => Promise.reject(reason) });
    const request = { path: EXPORT_PATH, query: new URLSearchParams(), authorization: `Bearer ${TOKEN}`, correlationId: null };

    const result = await handleExport(request, { ...t.deps, source: broken(new Error("boom")) });
    await handleExport(request, { ...t.deps, source: broken("no error object") });

    expect(result.status).toBe(500);
    expect(problemOf(result)).toMatchObject({ status: 500, code: "internal_error", detail: "The export failed unexpectedly" });
    expect(result.body).not.toContain("boom");
    expect(t.logs).toEqual([
      'Audit export failed {"correlationId":"made-1","status":500,"code":"internal_error","cause":"boom"}',
      'Audit export failed {"correlationId":"made-2","status":500,"code":"internal_error"}',
    ]);
  });
});

describe("the correlation id", () => {
  it("is taken from the request, sent to the audit service with every page, and returned", async () => {
    const t = setup({ entries: 250 });
    const result = await t.run("", { correlationId: "req-42" });
    expect(result.headers["x-correlation-id"]).toBe("req-42");
    expect(t.audit.calls.map((call) => call.headers.get("x-correlation-id"))).toEqual(["req-42", "req-42", "req-42"]);
  });

  it("is made when the request has none or one that is not safe", async () => {
    const t = setup({ entries: 5 });
    expect((await t.run()).headers["x-correlation-id"]).toBe("made-1");
    expect((await t.run("", { correlationId: "bad id\r\n" })).headers["x-correlation-id"]).toBe("made-2");
    expect(t.audit.calls.map((call) => call.headers.get("x-correlation-id"))).toEqual(["made-1", "made-2"]);
  });

  it("is on a problem as well", async () => {
    const t = setup({ entries: 5 });
    const refused = await t.run("nope=1", { correlationId: "req-7" });
    expect([refused.status, refused.headers["x-correlation-id"]]).toEqual([400, "req-7"]);
    const unauthorized = await t.run("", { authorization: null });
    expect([unauthorized.status, unauthorized.headers["x-correlation-id"]]).toEqual([401, "made-1"]);
  });
});

describe("the log", () => {
  it("has one line per export with its size and the names of the filters", async () => {
    const t = setup({ entries: 120, config: { maxRows: 110 } });
    await t.run("actor=user-1&format=jsonl", { correlationId: "req-1" });

    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toMatch(/^Audit export finished /);
    expect(JSON.parse(t.logs[0]?.replace("Audit export finished ", "") ?? "")).toEqual({
      correlationId: "req-1",
      format: "jsonl",
      filters: ["actor"],
      rows: 30,
      pages: 1,
      truncated: false,
      durationMs: expect.any(Number),
    });
  });

  it("tells a refusal from a failure", async () => {
    const t = setup({ entries: 5, config: { retries: 0 } });
    t.audit.respondWith(problem(403, "forbidden"), networkError);
    await t.run();
    await t.run();
    expect(t.logs).toEqual([
      'Audit export refused {"correlationId":"made-1","status":403,"code":"forbidden"}',
      'Audit export failed {"correlationId":"made-2","status":502,"code":"upstream_unreachable"}',
    ]);
  });

  it("never holds the token, a filter value or an entry", async () => {
    const fine = setup({ entries: 5 });
    await fine.run("actor=secret-user&subject=secret-subject");
    const refused = setup({ entries: 5, config: { retries: 0 } });
    refused.audit.respondWith(problem(401, "unauthorized"));
    await refused.run("actor=secret-user");
    const down = setup({ entries: 5, config: { retries: 0 } });
    down.audit.respondWith(networkError);
    await down.run("subject=secret-subject");

    const everything = [...fine.logs, ...refused.logs, ...down.logs].join("\n");
    expect(fine.logs.join("")).toContain('"filters":["actor","subject"]');
    for (const hidden of [TOKEN, ...TOKEN.split("."), "secret-user", "secret-subject", "evt-", "ref-"]) {
      expect(everything).not.toContain(hidden);
    }
  });
});

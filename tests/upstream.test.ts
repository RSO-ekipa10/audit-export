import { describe, expect, it } from "vitest";
import { UpstreamBadResponse, UpstreamClient, UpstreamRejected, UpstreamTransient, parseRetryAfter } from "../src/upstream.js";
import type { PageRequest } from "../src/upstream.js";
import { FakeAudit, hang, json, makeEntries, makeToken, networkError, problem, raw } from "./support/fake-audit.js";
import { TOKEN, setup, testConfig, upstreamOptions } from "./support/harness.js";

const page = (overrides: Partial<PageRequest> = {}): PageRequest => ({
  filters: [],
  limit: 100,
  cursor: null,
  authorization: `Bearer ${TOKEN}`,
  correlationId: "corr-1",
  ...overrides,
});
const untilTestEnds = (): AbortSignal => AbortSignal.timeout(10_000);
const failure = (outcome: Promise<unknown>): Promise<unknown> =>
  outcome.then(
    () => {
      throw new Error("the page was read");
    },
    (error: unknown) => error,
  );

describe("a page request", () => {
  it("is one GET /v1/audit with the caller's token, the correlation id, the filters and the limit", async () => {
    const t = setup({ entries: 3 });
    await t.client.fetchPage(page({ filters: [["type", "a.v1"], ["type", "b.v1"], ["actor", "user-1"]], limit: 7 }), untilTestEnds());

    expect(t.audit.calls).toHaveLength(1);
    const [call] = t.audit.calls;
    expect(call?.url.origin + (call?.url.pathname ?? "")).toBe("http://gateway.test/v1/audit");
    expect(call?.url.searchParams.getAll("type")).toEqual(["a.v1", "b.v1"]);
    expect(call?.url.searchParams.get("actor")).toBe("user-1");
    expect(call?.url.searchParams.get("limit")).toBe("7");
    expect(call?.url.searchParams.has("cursor")).toBe(false);
    expect(call?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(call?.headers.get("x-correlation-id")).toBe("corr-1");
  });

  it("never follows a redirect, which would carry the token elsewhere", async () => {
    const t = setup();
    await t.client.fetchPage(page(), untilTestEnds());
    expect(t.audit.calls[0]?.redirect).toBe("manual");

    t.audit.respondWith(raw(302, null, { location: "http://elsewhere.example/v1/audit" }));
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamBadResponse);
    expect(t.audit.calls).toHaveLength(2);
  });

  it("keeps a path prefix of the gateway address and sends the cursor of the page before", async () => {
    const asked: string[] = [];
    const stub = ((input: URL) => {
      asked.push(input.toString());
      return Promise.resolve(new Response(JSON.stringify({ items: [], nextCursor: null })));
    }) as typeof fetch;
    const client = new UpstreamClient({ ...upstreamOptions(testConfig(), stub), baseUrl: "http://gateway.test/gw" });

    await client.fetchPage(page({ cursor: "abc", limit: 25 }), untilTestEnds());

    expect(asked).toEqual(["http://gateway.test/gw/v1/audit?limit=25&cursor=abc"]);
  });

  it("returns the entries and the cursor as the service sent them", async () => {
    const t = setup({ entries: 5 });
    const first = await t.client.fetchPage(page({ limit: 3 }), untilTestEnds());
    expect(first.items.map((entry) => entry["seq"])).toEqual([5, 4, 3]);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await t.client.fetchPage(page({ limit: 3, cursor: first.nextCursor }), untilTestEnds());
    expect(second.items.map((entry) => entry["seq"])).toEqual([2, 1]);
    expect(second.nextCursor).toBeNull();
  });
});

describe("the fake audit service", () => {
  it("notes every request the contract does not allow", async () => {
    const audit = new FakeAudit(makeEntries(1), TOKEN);
    const client = new UpstreamClient(upstreamOptions(testConfig(), audit.fetch));

    await client.fetchPage(page({ filters: [["tenant", "other"], ["from", "yesterday"]], limit: 101 }), untilTestEnds());

    expect(audit.violations).toEqual([
      expect.stringMatching(/^request: tenant: not a parameter/),
      expect.stringMatching(/^request: from: .*date-time/),
      expect.stringMatching(/^request: limit: .*100/),
    ]);
  });
});

describe("an answer that asking again cannot change", () => {
  it.each([400, 401, 403, 404, 429, 500, 501])("is a rejection with its status: %i", async (status) => {
    const t = setup({ entries: 2 });
    t.audit.respondWith(problem(status, "scripted"));
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toBeInstanceOf(UpstreamRejected);
    expect(error).toMatchObject({ name: "UpstreamRejected", status, problem: { code: "scripted", detail: "scripted" } });
    expect(t.audit.calls).toHaveLength(1);
  });

  it("is what the service itself says to a token it does not know", async () => {
    const t = setup({ entries: 2, token: makeToken({ organization: "another-tenant" }) });
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toMatchObject({ status: 401, problem: { code: "unauthorized" }, wwwAuthenticate: "Bearer" });
  });

  it("passes on the code, a clipped detail and the field errors of the problem, and nothing else of the body", async () => {
    const t = setup();
    const body = {
      type: "urn:somewhere:else",
      code: "validation_failed",
      detail: "d".repeat(600),
      internal: "stays here",
      errors: [{ field: "from", message: "is not a date" }, { field: 1, message: "no field" }, { field: "to" }, "text", null],
    };
    t.audit.respondWith(json(400, body, { "retry-after": "7", "www-authenticate": 'Bearer realm="chance"' }));

    const error = (await failure(t.client.fetchPage(page(), untilTestEnds()))) as UpstreamRejected;

    expect(error.problem).toEqual({ code: "validation_failed", detail: "d".repeat(500), errors: [{ field: "from", message: "is not a date" }] });
    expect(error.retryAfterMs).toBe(7000);
    expect(error.wwwAuthenticate).toBe('Bearer realm="chance"');
  });

  it.each([
    ["a body that is no JSON", raw(403, "<html>forbidden</html>")],
    ["a body that is no object", json(403, ["forbidden"])],
    ["a code that is none, an empty detail, errors that are no list", json(403, { code: "Not A Code!", detail: "", errors: "many" })],
    ["no body", raw(403, null)],
  ])("passes on nothing of %s", async (_name, answer) => {
    const t = setup();
    t.audit.respondWith(answer);
    const error = (await failure(t.client.fetchPage(page(), untilTestEnds()))) as UpstreamRejected;
    expect(error).toMatchObject({ status: 403, problem: {} });
    expect(error.problem).toEqual({});
    expect(error.wwwAuthenticate).toBeUndefined();
  });
});

describe("an outage", () => {
  it.each([502, 503, 504])("is a %i of the service or the gateway", async (status) => {
    const t = setup();
    t.audit.respondWith(problem(status, "scripted", "later", { "retry-after": "4" }));
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toBeInstanceOf(UpstreamTransient);
    expect(error).toMatchObject({ name: "UpstreamTransient", reason: "status", status, retryAfterMs: 4000 });
  });

  it("is a request that never arrives", async () => {
    const t = setup();
    t.audit.respondWith(networkError);
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toMatchObject({ name: "UpstreamTransient", reason: "network" });
    expect((error as UpstreamTransient).status).toBeUndefined();
  });
});

describe("a 200 that is not an audit page", () => {
  it.each([
    ["no JSON", raw(200, "<html>")],
    ["no object", json(200, [])],
    ["no items", json(200, { nextCursor: null })],
    ["items that are not objects", json(200, { items: [1, "two"], nextCursor: null })],
    ["an item that is a list", json(200, { items: [[]], nextCursor: null })],
    ["no cursor field", json(200, { items: [] })],
    ["an empty cursor", json(200, { items: [], nextCursor: "" })],
    ["a cursor that is no text", json(200, { items: [], nextCursor: 5 })],
  ])("is refused: %s", async (_name, answer) => {
    const t = setup();
    t.audit.respondWith(answer);
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamBadResponse);
    expect(t.audit.calls).toHaveLength(1);
  });
});

describe("a caller that gives up", () => {
  it("ends the request, and the audit service is not blamed for it", async () => {
    const t = setup();
    t.audit.respondWith(hang);
    const controller = new AbortController();
    const outcome = failure(t.client.fetchPage(page(), controller.signal));
    setTimeout(() => controller.abort(), 10);

    const error = await outcome;

    expect(error).not.toBeInstanceOf(UpstreamTransient);
    expect(t.audit.calls[0]?.signal?.aborted).toBe(true);
  });
});

describe("Retry-After", () => {
  it("is read as whole seconds", () => {
    expect(parseRetryAfter("5", 0)).toBe(5000);
    expect(parseRetryAfter("0", 0)).toBe(0);
    expect(parseRetryAfter(" 12 ", 0)).toBe(12_000);
  });

  it("is read as an HTTP date, never as a wait in the past", () => {
    expect(parseRetryAfter(new Date(61_000).toUTCString(), 1000)).toBe(60_000);
    expect(parseRetryAfter(new Date(1000).toUTCString(), 9000)).toBe(0);
  });

  it.each(["soon", "Someday, maybe", "1.5", "-3", "2026-03-01", "", "   ", null])("is ignored when it is %j", (value) => {
    expect(parseRetryAfter(value, 0)).toBeUndefined();
  });
});

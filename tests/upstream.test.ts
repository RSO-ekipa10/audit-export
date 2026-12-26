import { isBrokenCircuitError } from "cockatiel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpstreamBadResponse, UpstreamBusy, UpstreamClient, UpstreamRejected, UpstreamTransient, parseRetryAfter } from "../src/upstream.js";
import type { PageRequest } from "../src/upstream.js";
import { auditContract } from "./support/contracts.js";
import { FakeAudit, hang, json, makeEntries, makeToken, networkError, pass, problem, raw } from "./support/fake-audit.js";
import type { Entry, Responder } from "./support/fake-audit.js";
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
// A 503 of the service itself: while the identity provider's keys cannot be fetched, no token can be checked.
const unavailable = problem(503, "identity_provider_unavailable");
// A 503 about one organization: its log does not exist yet.
const notReady = problem(503, "tenant_not_ready", "later", { "retry-after": "5" });
const newcomer = page({ authorization: `Bearer ${makeToken({ organization: { "new-co": { groups: ["/tenant-admin"] } } })}` });

/** Wraps responders so that each call notes how long after `since` it came (fake timers make that exact). */
function timed(since: number, responders: Responder[]): { at: number[]; script: Responder[] } {
  const at: number[] = [];
  const script = responders.map<Responder>((responder) => (call) => {
    at.push(Date.now() - since);
    return responder(call);
  });
  return { at, script };
}

afterEach(() => {
  vi.useRealTimers();
});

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
  it.each([400, 401, 403, 404, 500, 501])("is a rejection with its status, asked once: %i", async (status) => {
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
    t.audit.respondWith(json(400, body, { "www-authenticate": 'Bearer realm="chance"' }));

    const error = (await failure(t.client.fetchPage(page(), untilTestEnds()))) as UpstreamRejected;

    expect(error.problem).toEqual({ code: "validation_failed", detail: "d".repeat(500), errors: [{ field: "from", message: "is not a date" }] });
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
    expect(error.status).toBe(403);
    expect(error.problem).toEqual({});
    expect(error.wwwAuthenticate).toBeUndefined();
  });
});

describe("an outage", () => {
  it.each([502, 503, 504])("is tried again after a %i, and the page is read once the service is back", async (status) => {
    const t = setup({ entries: 2 });
    t.audit.respondWith(problem(status, "scripted"));
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
    expect(t.audit.calls).toHaveLength(2);
  });

  it("is tried again after a network error", async () => {
    const t = setup({ entries: 2 });
    t.audit.respondWith(networkError, networkError);
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
    expect(t.audit.calls).toHaveLength(3);
  });

  it("is tried again when a page does not answer in time, and the request that hangs is cancelled", async () => {
    const t = setup({ entries: 2, config: { pageTimeoutMs: 300 } });
    t.audit.respondWith(hang);
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
    expect(t.audit.calls).toHaveLength(2);
    expect(t.audit.calls[0]?.signal?.aborted).toBe(true);
  });

  it.each([
    [
      "a status",
      { retries: 2 },
      problem(503, "identity_provider_unavailable", "later", { "retry-after": "0" }),
      { reason: "status", status: 503, retryAfterMs: 0, code: "identity_provider_unavailable" },
    ],
    ["the network", { retries: 2 }, networkError, { reason: "network" }],
    ["the page timeout", { retries: 2, pageTimeoutMs: 10 }, hang, { reason: "timeout" }],
  ])("ends the page after the configured tries and names %s as the cause", async (_name, config, down, expected) => {
    const t = setup({ entries: 2, config });
    t.audit.respondWith(down, down, down);
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toBeInstanceOf(UpstreamTransient);
    expect(error).toMatchObject({ name: "UpstreamTransient", ...expected });
    expect(t.audit.calls).toHaveLength(3);
  });

  it("is asked once when no retries are configured", async () => {
    const t = setup({ config: { retries: 0 } });
    t.audit.respondWith(unavailable);
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    expect(t.audit.calls).toHaveLength(1);
  });
});

describe("a 503 about the caller's organization alone", () => {
  it("is asked once, even with time and retries to spare, and keeps its code and its Retry-After", async () => {
    const t = setup({ entries: 2, config: { retries: 3, retryMaxMs: 10_000 } });
    t.audit.respondWith(notReady);
    const error = await failure(t.client.fetchPage(newcomer, untilTestEnds()));
    expect(error).toBeInstanceOf(UpstreamTransient);
    expect(error).toMatchObject({ status: 503, code: "tenant_not_ready", retryAfterMs: 5000, organizationScoped: true });
    expect(t.audit.calls).toHaveLength(1);
  });

  it.each([
    ["a 503 of the service itself", unavailable],
    ["a 503 without a problem body, as the gateway sends it", raw(503, "no available server")],
    ["the code on a 502", problem(502, "tenant_not_ready")],
  ])("is not what %s is: that one is tried again", async (_name, down) => {
    const t = setup({ entries: 2, config: { retries: 1 } });
    t.audit.respondWith(down, down);
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toMatchObject({ name: "UpstreamTransient", organizationScoped: false });
    expect(t.audit.calls).toHaveLength(2);
  });
});

describe("a gateway that takes no more requests for the moment", () => {
  const busy = problem(429, "too_many_requests", "slow down", { "retry-after": "0" });

  it("is asked again until the page has its turn, however few retries an outage gets", async () => {
    const t = setup({ entries: 2, config: { retries: 0 } });
    t.audit.respondWith(busy, busy, busy, busy, busy, pass);
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
    expect(t.audit.calls).toHaveLength(6);
  });

  it("is no outage: the breaker stays closed, also for the pages after it", async () => {
    const t = setup({ entries: 2, config: { breakerThreshold: 1, breakerResetMs: 600_000 } });
    t.audit.respondWith(busy, busy, pass, pass);
    await t.client.fetchPage(page(), untilTestEnds());
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
  });

  it("gets longer and longer pauses of two seconds at most, on top of what it asks for", async () => {
    vi.useFakeTimers();
    const t = setup({ entries: 1, config: { retryBaseMs: 1000, retryMaxMs: 10_000 } });
    const asksFor = problem(429, "too_many_requests", "slow down", { "retry-after": "3" });
    const { at, script } = timed(Date.now(), [busy, busy, busy, asksFor, pass]);
    t.audit.respondWith(...script);

    const outcome = t.client.fetchPage(page(), AbortSignal.timeout(60_000));
    await vi.advanceTimersByTimeAsync(20_000);

    await outcome;
    // Half of 1, 2, 2 and 2 s without any luck in the draw, and the 3 s of the last answer.
    expect(at).toEqual([0, 500, 1500, 2500, 6500]);
  });

  it("spreads the exports it refused together", async () => {
    vi.useFakeTimers();
    const t = setup({ entries: 1, config: { retryBaseMs: 1000, retryMaxMs: 10_000 } });
    const client = new UpstreamClient({ ...upstreamOptions(t.config, t.audit.fetch), random: () => 1 });
    const { at, script } = timed(Date.now(), [busy, pass]);
    t.audit.respondWith(...script);

    const outcome = client.fetchPage(page(), untilTestEnds());
    await vi.advanceTimersByTimeAsync(5000);

    await outcome;
    expect(at).toEqual([0, 1000]);
  });

  it.each([
    ["the export has no time left for a wait", { deadlineAt: 1000 }, busy, { retryAfterMs: 0 }],
    ["it asks for more than the longest wait", {}, problem(429, "too_many_requests", "slow down", { "retry-after": "120" }), { retryAfterMs: 120_000 }],
  ])("ends the page when %s", async (_name, { deadlineAt }: { deadlineAt?: number }, answer, expected) => {
    const t = setup({ config: { retryMaxMs: 5000 } });
    t.audit.respondWith(answer);
    const error = await failure(t.client.fetchPage(page(deadlineAt === undefined ? {} : { deadlineAt: Date.now() + deadlineAt }), untilTestEnds()));
    expect(error).toBeInstanceOf(UpstreamBusy);
    expect(error).toMatchObject({ name: "UpstreamBusy", ...expected });
    expect(t.audit.calls).toHaveLength(1);
  });

  it("makes an export slower, not shorter", async () => {
    const t = setup({ entries: 250 });
    t.audit.respondWith(busy, pass, busy, busy, busy, pass, busy, pass);
    const answer = await t.run("format=jsonl");
    expect(answer.status).toBe(200);
    expect(answer.headers).toMatchObject({ "x-export-rows": "250", "x-export-truncated": "false" });
    expect(t.audit.calls).toHaveLength(8);
  });
});

describe("the wait between two tries", () => {
  it("doubles from the base and stops growing at the longest wait", async () => {
    vi.useFakeTimers();
    const t = setup({ entries: 1, config: { retries: 4, retryBaseMs: 100, retryMaxMs: 250 } });
    const { at, script } = timed(Date.now(), [unavailable, unavailable, unavailable, unavailable, pass]);
    t.audit.respondWith(...script);

    const outcome = t.client.fetchPage(page(), untilTestEnds());
    await vi.advanceTimersByTimeAsync(2000);

    expect((await outcome).items).toHaveLength(1);
    expect(at).toEqual([0, 100, 300, 550, 800]);
  });

  it("is stretched by up to a quarter at random", async () => {
    vi.useFakeTimers();
    const t = setup({ entries: 1, config: { retryBaseMs: 100, retryMaxMs: 1000 } });
    const client = new UpstreamClient({ ...upstreamOptions(t.config, t.audit.fetch), random: () => 1 });
    const { at, script } = timed(Date.now(), [unavailable, pass]);
    t.audit.respondWith(...script);

    const outcome = client.fetchPage(page(), untilTestEnds());
    await vi.advanceTimersByTimeAsync(1000);

    await outcome;
    expect(at).toEqual([0, 125]);
  });

  it("is not started when the longest one could end after the export does", async () => {
    vi.useFakeTimers();
    const t = setup({ config: { retries: 2, retryBaseMs: 10, retryMaxMs: 4000 } });
    t.audit.respondWith(unavailable);

    const outcome = failure(t.client.fetchPage(page({ deadlineAt: Date.now() + 5000 }), untilTestEnds()));
    await vi.advanceTimersByTimeAsync(20_000);

    expect(await outcome).toBeInstanceOf(UpstreamTransient);
    expect(t.audit.calls).toHaveLength(1);
  });

  it("is taken while the export has time for it", async () => {
    const t = setup({ entries: 1 });
    t.audit.respondWith(unavailable);
    expect((await t.client.fetchPage(page({ deadlineAt: Date.now() + 60_000 }), untilTestEnds())).items).toHaveLength(1);
    expect(t.audit.calls).toHaveLength(2);
  });
});

describe("Retry-After", () => {
  it("is waited for before the next try, when it is longer than the backoff", async () => {
    vi.useFakeTimers();
    const t = setup({ entries: 2, config: { retryMaxMs: 5000 } });
    const { at, script } = timed(Date.now(), [problem(503, "identity_provider_unavailable", "later", { "retry-after": "2" }), pass]);
    t.audit.respondWith(...script);

    const outcome = t.client.fetchPage(page(), untilTestEnds());
    await vi.advanceTimersByTimeAsync(5000);

    expect((await outcome).items).toHaveLength(2);
    expect(at).toEqual([0, 2000]);
  });

  it("is not waited for when it is longer than the longest wait: the failure is reported with it", async () => {
    const t = setup({ config: { retryMaxMs: 50 } });
    t.audit.respondWith(problem(503, "identity_provider_unavailable", "later", { "retry-after": "120" }));
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(error).toMatchObject({ name: "UpstreamTransient", status: 503, retryAfterMs: 120_000 });
    expect(t.audit.calls).toHaveLength(1);
  });

  it("is not waited for when the export would be over by then", async () => {
    const t = setup({ config: { retryMaxMs: 5000 } });
    t.audit.respondWith(problem(503, "identity_provider_unavailable", "later", { "retry-after": "3" }));
    const error = await failure(t.client.fetchPage(page({ deadlineAt: Date.now() + 1000 }), untilTestEnds()));
    expect(error).toMatchObject({ name: "UpstreamTransient", retryAfterMs: 3000 });
    expect(t.audit.calls).toHaveLength(1);
  });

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

describe("the circuit breaker", () => {
  it("opens after outages in a row, refuses calls without asking the service, and lets one through after the reset time", async () => {
    vi.useFakeTimers();
    const t = setup({ entries: 2, config: { retries: 0, breakerThreshold: 3, breakerResetMs: 1000 } });
    t.audit.respondWith(unavailable, unavailable, unavailable);
    for (let call = 0; call < 3; call += 1) {
      expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    }

    expect(isBrokenCircuitError(await failure(t.client.fetchPage(page(), untilTestEnds())))).toBe(true);
    expect(t.audit.calls).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(1001);
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
    expect(t.audit.calls).toHaveLength(4);
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(2);
  });

  it("opens again at once when the try after the reset time fails too", async () => {
    vi.useFakeTimers();
    const t = setup({ config: { retries: 0, breakerThreshold: 2, breakerResetMs: 1000 } });
    t.audit.respondWith(unavailable, unavailable, unavailable);
    await failure(t.client.fetchPage(page(), untilTestEnds()));
    await failure(t.client.fetchPage(page(), untilTestEnds()));
    await vi.advanceTimersByTimeAsync(1001);

    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    expect(isBrokenCircuitError(await failure(t.client.fetchPage(page(), untilTestEnds())))).toBe(true);
    expect(t.audit.calls).toHaveLength(3);
  });

  it("counts every try of a retried page, so one export is enough to notice a service that is down", async () => {
    const t = setup({ config: { retries: 2, breakerThreshold: 3 } });
    t.audit.respondWith(unavailable, unavailable, unavailable);
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    expect(isBrokenCircuitError(await failure(t.client.fetchPage(page(), untilTestEnds())))).toBe(true);
    expect(t.audit.calls).toHaveLength(3);
  });

  it("counts a page that does not answer in time: the service is too slow", async () => {
    const t = setup({ entries: 1, config: { retries: 0, breakerThreshold: 2, pageTimeoutMs: 10 } });
    t.audit.respondWith(hang, hang);
    for (let call = 0; call < 2; call += 1) {
      expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toMatchObject({ name: "UpstreamTransient", reason: "timeout" });
    }
    expect(isBrokenCircuitError(await failure(t.client.fetchPage(page(), untilTestEnds())))).toBe(true);
  });

  it("stays closed for the other organizations after exports of one whose log is not there yet", async () => {
    const t = setup({ entries: 1, config: { retries: 2, breakerThreshold: 2 } });
    t.audit.respondWith(notReady, notReady);
    for (let call = 0; call < 2; call += 1) {
      expect(await failure(t.client.fetchPage(newcomer, untilTestEnds()))).toMatchObject({ code: "tenant_not_ready" });
    }
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(1);
    expect(t.audit.calls).toHaveLength(3);
  });

  it.each([
    ["a refused connection", networkError],
    ["a 502", problem(502, "bad_gateway")],
    ["a 503 of the service itself", unavailable],
    ["a 503 of the gateway, without a problem body", raw(503, "no available server")],
  ])("still opens on a real outage: %s", async (_name, down) => {
    const t = setup({ entries: 1, config: { retries: 0, breakerThreshold: 2 } });
    t.audit.respondWith(down, down);
    for (let call = 0; call < 2; call += 1) {
      expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    }
    expect(isBrokenCircuitError(await failure(t.client.fetchPage(page(), untilTestEnds())))).toBe(true);
    expect(t.audit.calls).toHaveLength(2);
  });

  it("does not count what the caller got wrong: a refused token or filter is no outage", async () => {
    const t = setup({ entries: 1, config: { retries: 0, breakerThreshold: 2 } });
    const refusedToken = problem(401, "unauthorized");
    t.audit.respondWith(refusedToken, refusedToken, refusedToken, problem(400, "validation_failed"), problem(403, "forbidden"));
    for (let call = 0; call < 5; call += 1) {
      expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamRejected);
    }
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(1);
  });

  it("starts counting anew after a page that was read", async () => {
    const t = setup({ entries: 1, config: { retries: 0, breakerThreshold: 2 } });
    t.audit.respondWith(unavailable, pass, unavailable);
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    await t.client.fetchPage(page(), untilTestEnds());
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamTransient);
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(1);
  });

  // The breaker is shared by every export of the instance; one tenant's long exports must not open it for the others.
  it("does not count an export that ran into its own deadline", async () => {
    const t = setup({ entries: 1, config: { retries: 0, breakerThreshold: 3, pageTimeoutMs: 5000 } });
    t.audit.respondWith(hang, hang, hang, hang);
    for (let call = 0; call < 4; call += 1) {
      const ownDeadline = new AbortController();
      const outcome = failure(t.client.fetchPage(page(), ownDeadline.signal));
      setTimeout(() => ownDeadline.abort(), 5);
      const error = await outcome;
      expect(isBrokenCircuitError(error)).toBe(false);
      expect(error).not.toBeInstanceOf(UpstreamTransient);
    }
    expect((await t.client.fetchPage(page(), untilTestEnds())).items).toHaveLength(1);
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
  ])("is refused and not asked for again: %s", async (_name, answer) => {
    const t = setup();
    t.audit.respondWith(answer);
    expect(await failure(t.client.fetchPage(page(), untilTestEnds()))).toBeInstanceOf(UpstreamBadResponse);
    expect(t.audit.calls).toHaveLength(1);
  });
});

describe("the entries of a page", () => {
  const sound = (): Entry => ({ ...makeEntries(1)[0] });
  const pageOf = (...items: unknown[]): Responder => json(200, { items, nextCursor: null });
  const refusal = async (answer: Responder): Promise<unknown> => {
    const t = setup();
    t.audit.respondWith(answer);
    const error = await failure(t.client.fetchPage(page(), untilTestEnds()));
    expect(t.audit.calls).toHaveLength(1);
    return error;
  };
  const required = auditContract.document["components"].schemas.AuditEntry.required as string[];

  it.each(required)("are refused when one lacks %s", async (field) => {
    const { [field]: _gone, ...entry } = sound();
    const error = await refusal(pageOf(entry));
    expect(error).toBeInstanceOf(UpstreamBadResponse);
    expect(error).toMatchObject({ message: `The audit service sent an entry without a valid ${field}` });
  });

  it.each([
    ["seq", "1"],
    ["seq", 0],
    ["seq", 1.5],
    ["eventId", 17],
    ["eventType", null],
    ["source", ["/chance/markets"]],
    ["subject", { id: "market-1" }],
    ["actor", 4],
    ["correlationId", false],
    ["causationId", {}],
    ["occurredAt", "yesterday"],
    ["occurredAt", 1_772_323_200_000],
    ["recordedAt", "2026-02-30T00:00:00Z"],
    ["prevHash", "A".repeat(64)],
    ["hash", "abc"],
  ])("are refused when %s holds %j", async (field, value) => {
    expect(await refusal(pageOf({ ...sound(), [field]: value }))).toMatchObject({ message: `The audit service sent an entry without a valid ${field}` });
  });

  it("are checked one by one, not only the first", async () => {
    const { hash: _gone, ...broken } = sound();
    expect(await refusal(pageOf(sound(), sound(), broken))).toBeInstanceOf(UpstreamBadResponse);
  });

  it("are taken with null where the contract allows it, any payload, and fields the contract does not name", async () => {
    const t = setup();
    const entry = { ...sound(), actor: null, correlationId: null, causationId: null, payload: null, note: "kept" };
    t.audit.respondWith(pageOf(entry, { ...sound(), seq: 9_007_199_254_740_991, payload: [1, "two"] }));
    const read = await t.client.fetchPage(page(), untilTestEnds());
    expect(read.items).toEqual([entry, expect.objectContaining({ payload: [1, "two"] })]);
  });
});

describe("a caller that gives up", () => {
  it("is not worth another try, even when the last answer was an outage", async () => {
    const t = setup({ entries: 1 });
    const caller = new AbortController();
    t.audit.respondWith((call) => {
      caller.abort();
      return unavailable(call);
    });

    expect(await failure(t.client.fetchPage(page(), caller.signal))).toBeInstanceOf(UpstreamTransient);
    expect(t.audit.calls).toHaveLength(1);
  });

  it("ends the request at once; nothing is tried again and the audit service is not blamed", async () => {
    const t = setup();
    t.audit.respondWith(hang);
    const controller = new AbortController();
    const outcome = failure(t.client.fetchPage(page(), controller.signal));
    setTimeout(() => controller.abort(), 10);

    const error = await outcome;

    expect(error).not.toBeInstanceOf(UpstreamTransient);
    expect(t.audit.calls).toHaveLength(1);
    expect(t.audit.calls[0]?.signal?.aborted).toBe(true);
  });
});

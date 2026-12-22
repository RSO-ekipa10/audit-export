import { describe, expect, it } from "vitest";
import { collectEntries } from "../src/pager.js";
import type { CollectOptions } from "../src/pager.js";
import { ExportProblem } from "../src/problems.js";
import type { AuditEntry, AuditPage, PageRequest, PageSource } from "../src/upstream.js";
import { hang, json, networkError, pass, problem } from "./support/fake-audit.js";
import { TOKEN, setup } from "./support/harness.js";

const options = (overrides: Partial<CollectOptions> = {}): CollectOptions => ({
  filters: [],
  maxRows: 1000,
  pageSize: 100,
  authorization: `Bearer ${TOKEN}`,
  correlationId: "corr-1",
  deadlineAt: Date.now() + 5000,
  ...overrides,
});
const untilTestEnds = (): AbortSignal => AbortSignal.timeout(10_000);
const seqs = (entries: AuditEntry[]): unknown[] => entries.map((entry) => entry["seq"]);
const countDown = (from: number, to = 1): number[] => Array.from({ length: from - to + 1 }, (_, index) => from - index);
const badGateway = problem(502, "bad_gateway");

/** A source that hands out the given pages in turn and notes what it was asked. */
function scripted(...pages: AuditPage[]): PageSource & { asked: PageRequest[] } {
  const asked: PageRequest[] = [];
  return {
    asked,
    fetchPage: (request) => {
      asked.push(request);
      const page = pages[Math.min(asked.length, pages.length) - 1];
      return page ? Promise.resolve(page) : Promise.reject(new Error("no page scripted"));
    },
  };
}

describe("reading to the end of the log", () => {
  it("follows the cursor from the newest entry to the oldest, without a gap or a repeat", async () => {
    const t = setup({ entries: 250 });
    const result = await collectEntries(t.client, options(), untilTestEnds());

    expect(seqs(result.entries)).toEqual(countDown(250));
    expect(result).toMatchObject({ truncated: false, pages: 3 });
    expect(t.audit.calls.map((call) => call.url.searchParams.has("cursor"))).toEqual([false, true, true]);
    expect(new Set(t.audit.calls.map((call) => call.url.searchParams.get("cursor"))).size).toBe(3);
  });

  it("needs one page for a short log and for an empty one", async () => {
    const short = await collectEntries(setup({ entries: 40 }).client, options(), untilTestEnds());
    expect(short).toMatchObject({ truncated: false, pages: 1 });
    expect(short.entries).toHaveLength(40);

    const empty = await collectEntries(setup().client, options(), untilTestEnds());
    expect(empty).toEqual({ entries: [], truncated: false, pages: 1 });
  });

  it("is complete when the log is exactly as long as a page", async () => {
    const t = setup({ entries: 100 });
    expect(await collectEntries(t.client, options(), untilTestEnds())).toMatchObject({ truncated: false, pages: 1 });
    expect(t.audit.calls).toHaveLength(1);
  });

  it("sends the filters, the token, the correlation id and the deadline with every page", async () => {
    const source = scripted({ items: [{ seq: 2 }], nextCursor: "c1" }, { items: [{ seq: 1 }], nextCursor: null });
    const asked = options({ filters: [["actor", "user-1"]], deadlineAt: 1_900_000_000_000 });

    await collectEntries(source, asked, untilTestEnds());

    expect(source.asked).toEqual([
      { filters: [["actor", "user-1"]], authorization: `Bearer ${TOKEN}`, correlationId: "corr-1", deadlineAt: 1_900_000_000_000, limit: 100, cursor: null },
      { filters: [["actor", "user-1"]], authorization: `Bearer ${TOKEN}`, correlationId: "corr-1", deadlineAt: 1_900_000_000_000, limit: 100, cursor: "c1" },
    ]);
  });

  it("gets only the rows that match the type and the actor, over several pages", async () => {
    const t = setup({ entries: 250 });
    const filters = [["type", "si.chance.markets.MarketOpened.v1"], ["actor", "user-2"]] as const;

    const result = await collectEntries(t.client, options({ pageSize: 20, filters }), untilTestEnds());

    expect(seqs(result.entries)).toEqual(countDown(250).filter((seq) => seq % 4 === 2));
    expect(result.pages).toBe(4);
    for (const call of t.audit.calls) {
      expect(call.url.searchParams.get("type")).toBe("si.chance.markets.MarketOpened.v1");
      expect(call.url.searchParams.get("actor")).toBe("user-2");
    }
  });

  it("filters by time, by correlation id and by subject", async () => {
    const t = setup({ entries: 30 });
    const between = await collectEntries(t.client, options({ filters: [["from", "2026-03-01T00:00:10Z"], ["to", "2026-03-01T00:00:20Z"]] }), untilTestEnds());
    expect(seqs(between.entries)).toEqual(countDown(20, 10));

    const oneOperation = await collectEntries(t.client, options({ filters: [["correlationId", "op-3"]] }), untilTestEnds());
    expect(seqs(oneOperation.entries)).toEqual([27, 21, 15, 9, 3]);

    const oneMarket = await collectEntries(t.client, options({ filters: [["subject", "market-2"]] }), untilTestEnds());
    expect(seqs(oneMarket.entries)).toEqual([22, 12, 2]);
  });
});

describe("the row cap", () => {
  it("ends the export at the cap, asks for no more rows than it needs, and says that more exist", async () => {
    const t = setup({ entries: 250 });
    const result = await collectEntries(t.client, options({ maxRows: 150 }), untilTestEnds());

    expect(result).toMatchObject({ truncated: true, pages: 2 });
    expect(seqs(result.entries)).toEqual(countDown(250, 101));
    expect(t.audit.calls.map((call) => call.url.searchParams.get("limit"))).toEqual(["100", "50"]);
  });

  it("ends inside the first page when the cap is smaller than a page", async () => {
    const t = setup({ entries: 250 });
    const result = await collectEntries(t.client, options({ maxRows: 7 }), untilTestEnds());
    expect(result).toMatchObject({ truncated: true, pages: 1 });
    expect(seqs(result.entries)).toEqual(countDown(250, 244));
    expect(t.audit.calls[0]?.url.searchParams.get("limit")).toBe("7");
  });

  it("does not call a log truncated that ends exactly at the cap", async () => {
    const t = setup({ entries: 250 });
    const result = await collectEntries(t.client, options({ maxRows: 250 }), untilTestEnds());
    expect(result).toMatchObject({ truncated: false, pages: 3 });
    expect(result.entries).toHaveLength(250);
  });

  it("holds even against a service that sends a longer page than it was asked for", async () => {
    const tooLong = scripted({ items: countDown(10).map((seq) => ({ seq })), nextCursor: null });
    const result = await collectEntries(tooLong, options({ maxRows: 4 }), untilTestEnds());
    expect(seqs(result.entries)).toEqual([10, 9, 8, 7]);
    expect(result.truncated).toBe(true);
  });
});

describe("a log that cannot be read to its end", () => {
  it("is a failure, never a shorter result, when a later page stays down after its retries", async () => {
    const t = setup({ entries: 250 });
    t.audit.respondWith(pass, badGateway, badGateway, badGateway);
    await expect(collectEntries(t.client, options(), untilTestEnds())).rejects.toMatchObject({ name: "UpstreamTransient", status: 502 });
    expect(t.audit.calls).toHaveLength(4);
  });

  it("still returns every row once when a later page fails and then recovers", async () => {
    const t = setup({ entries: 250 });
    t.audit.respondWith(pass, networkError, pass, badGateway);
    const result = await collectEntries(t.client, options(), untilTestEnds());
    expect(seqs(result.entries)).toEqual(countDown(250));
    expect(t.audit.calls).toHaveLength(5);
  });

  it("passes on a 401 of a later page, as for a token that expired on the way", async () => {
    const t = setup({ entries: 250 });
    t.audit.respondWith(pass, problem(401, "unauthorized"));
    await expect(collectEntries(t.client, options(), untilTestEnds())).rejects.toMatchObject({ name: "UpstreamRejected", status: 401 });
  });

  it("passes on a 400 of the first page: the audit service refused the filters", async () => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(problem(400, "validation_failed"));
    await expect(collectEntries(t.client, options(), untilTestEnds())).rejects.toMatchObject({ name: "UpstreamRejected", status: 400 });
  });

  it("blames the audit service, not the caller, for a 400 of a later page: it refused its own cursor", async () => {
    const t = setup({ entries: 250 });
    t.audit.respondWith(pass, problem(400, "validation_failed"));
    const error: unknown = await collectEntries(t.client, options(), untilTestEnds()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ExportProblem);
    expect(error).toMatchObject({ status: 502, code: "upstream_bad_response", message: "The audit service refused a cursor it had issued" });
  });

  it("refuses an empty page that still has a cursor", async () => {
    const t = setup({ entries: 5 });
    t.audit.respondWith(json(200, { items: [], nextCursor: "abc" }));
    await expect(collectEntries(t.client, options(), untilTestEnds())).rejects.toMatchObject({ status: 502, code: "upstream_bad_response" });
    expect(t.audit.calls).toHaveLength(1);
  });

  it("refuses a cursor that comes back instead of going round for ever", async () => {
    const circle = scripted({ items: [{ seq: 3 }], nextCursor: "a" }, { items: [{ seq: 2 }], nextCursor: "b" }, { items: [{ seq: 1 }], nextCursor: "a" });
    await expect(collectEntries(circle, options(), untilTestEnds())).rejects.toMatchObject({
      code: "upstream_bad_response",
      message: "The audit service sent a cursor that does not move on",
    });
    expect(circle.asked).toHaveLength(3);
  });

  it("ends when the export's signal aborts, even while a page hangs", async () => {
    const t = setup({ entries: 250, config: { pageTimeoutMs: 60_000 } });
    t.audit.respondWith(pass, hang);
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 30);

    const error: unknown = await collectEntries(t.client, options(), deadline.signal).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ExportProblem);
    expect(t.audit.calls).toHaveLength(2);
  });
});

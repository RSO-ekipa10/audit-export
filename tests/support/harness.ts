import { afterEach, expect } from "vitest";
import type { Config } from "../../src/config.js";
import { handleExport } from "../../src/export.js";
import type { ExportDeps, Logger } from "../../src/export.js";
import type { HttpResult } from "../../src/problems.js";
import { UpstreamClient } from "../../src/upstream.js";
import type { UpstreamOptions } from "../../src/upstream.js";
import { FakeAudit, makeEntries, makeToken } from "./fake-audit.js";
import type { Entry } from "./fake-audit.js";

/** The settings of a test: a gateway that does not exist, and numbers so small that retries and timeouts take milliseconds. */
export const testConfig = (overrides: Partial<Config> = {}): Config => ({
  auditApiBaseUrl: "http://gateway.test",
  maxRows: 1000,
  pageSize: 100,
  deadlineMs: 5000,
  pageTimeoutMs: 1000,
  retries: 2,
  retryBaseMs: 1,
  retryMaxMs: 50,
  breakerThreshold: 5,
  breakerResetMs: 1000,
  tenantClaim: "organization",
  csvBom: false,
  ...overrides,
});

export const upstreamOptions = (config: Config, fetchFn: typeof fetch): UpstreamOptions => ({
  baseUrl: config.auditApiBaseUrl,
  pageTimeoutMs: config.pageTimeoutMs,
  retries: config.retries,
  retryBaseMs: config.retryBaseMs,
  retryMaxMs: config.retryMaxMs,
  breakerThreshold: config.breakerThreshold,
  breakerResetMs: config.breakerResetMs,
  fetchFn,
  // No jitter, so a test knows every wait exactly.
  random: () => 0,
});

export const TOKEN = makeToken();
export const EXPORT_PATH = "/api/audit-export";
/** The moment every export of a test happens at; its day is in the file names. */
export const NOW = new Date("2026-03-11T10:00:00Z");

const fakes: FakeAudit[] = [];

// A request the contract does not allow, or an answer that does not match it, fails the test that caused it.
afterEach(() => {
  for (const audit of fakes.splice(0)) expect(audit.violations).toEqual([]);
});

export interface Setup {
  audit: FakeAudit;
  client: UpstreamClient;
  config: Config;
  deps: ExportDeps;
  /** Every log line of the exports, message and data as text. */
  logs: string[];
  /** One export. The caller sends the token the fake accepts unless `authorization` says otherwise (null: no header). */
  run(query?: string, headers?: { authorization?: string | null; correlationId?: string }): Promise<HttpResult>;
}

/** A fake audit service holding `entries` (a count makes that many), a client that talks to it and an export on top. */
export function setup(options: { entries?: number | Entry[]; config?: Partial<Config>; token?: string } = {}): Setup {
  const entries = typeof options.entries === "number" ? makeEntries(options.entries) : (options.entries ?? []);
  const token = options.token ?? TOKEN;
  const audit = new FakeAudit(entries, token);
  fakes.push(audit);
  const config = testConfig(options.config);
  const client = new UpstreamClient(upstreamOptions(config, audit.fetch));

  const logs: string[] = [];
  const note = (message: string, data: Record<string, unknown> = {}): void => void logs.push(`${message} ${JSON.stringify(data)}`);
  const logger: Logger = { info: note, warn: note, error: note };
  let made = 0;
  const deps: ExportDeps = { config, source: client, logger, now: () => NOW, newId: () => `made-${(made += 1)}` };

  return {
    audit,
    client,
    config,
    deps,
    logs,
    run: (query = "", headers = {}) =>
      handleExport(
        {
          path: EXPORT_PATH,
          query: new URLSearchParams(query),
          authorization: headers.authorization === undefined ? `Bearer ${token}` : headers.authorization,
          correlationId: headers.correlationId ?? null,
        },
        deps,
      ),
  };
}

/** The body of a problem answer. */
export const problemOf = (result: HttpResult): Record<string, any> => JSON.parse(result.body);

/** The entries of a JSON Lines body. */
export const jsonLines = (result: HttpResult): Array<Record<string, any>> =>
  result.body
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));

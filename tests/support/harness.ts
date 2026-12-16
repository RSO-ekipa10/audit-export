import { afterEach, expect } from "vitest";
import type { Config } from "../../src/config.js";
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

const fakes: FakeAudit[] = [];

// A request the contract does not allow, or an answer that does not match it, fails the test that caused it.
afterEach(() => {
  for (const audit of fakes.splice(0)) expect(audit.violations).toEqual([]);
});

export interface Setup {
  audit: FakeAudit;
  client: UpstreamClient;
  config: Config;
}

/** A fake audit service holding `entries` (a count makes that many), and a client that talks to it. */
export function setup(options: { entries?: number | Entry[]; config?: Partial<Config>; token?: string } = {}): Setup {
  const entries = typeof options.entries === "number" ? makeEntries(options.entries) : (options.entries ?? []);
  const audit = new FakeAudit(entries, options.token ?? TOKEN);
  fakes.push(audit);
  const config = testConfig(options.config);
  return { audit, client: new UpstreamClient(upstreamOptions(config, audit.fetch)), config };
}

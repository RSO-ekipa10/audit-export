import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigError, MAX_DEADLINE_MS, loadConfig } from "../src/config.js";

const base = { AUDIT_API_BASE_URL: "https://gateway.example" };
const problems = (env: Record<string, string>): readonly string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("the settings were accepted");
};

describe("loadConfig", () => {
  it("needs only the address of the gateway and defaults the rest", () => {
    expect(loadConfig(base)).toEqual({
      auditApiBaseUrl: "https://gateway.example",
      maxRows: 50_000,
      pageSize: 100,
      concurrency: 10,
      deadlineMs: 180_000,
      pageTimeoutMs: 15_000,
      retries: 2,
      retryBaseMs: 250,
      retryMaxMs: 10_000,
      breakerThreshold: 5,
      breakerResetMs: 30_000,
      tenantClaim: "organization",
      csvBom: true,
    });
  });

  it("keeps every deadline below the function timeout of host.json, and that below the platform's 230 seconds", () => {
    const host = JSON.parse(readFileSync(new URL("../host.json", import.meta.url), "utf8")) as { functionTimeout: string };
    const [hours = 0, minutes = 0, seconds = 0] = host.functionTimeout.split(":").map(Number);
    const functionTimeoutMs = ((hours * 60 + minutes) * 60 + seconds) * 1000;

    expect(loadConfig(base).deadlineMs).toBeLessThan(MAX_DEADLINE_MS);
    expect(MAX_DEADLINE_MS).toBeLessThan(functionTimeoutMs);
    expect(functionTimeoutMs).toBeLessThan(230_000);
  });

  it("reads every setting", () => {
    const config = loadConfig({
      ...base,
      AUDIT_API_BASE_URL: "http://localhost:8080/gw/",
      EXPORT_MAX_ROWS: "10",
      EXPORT_PAGE_SIZE: "5",
      EXPORT_CONCURRENCY: "4",
      EXPORT_DEADLINE_MS: "1000",
      UPSTREAM_PAGE_TIMEOUT_MS: "200",
      UPSTREAM_RETRIES: "0",
      UPSTREAM_RETRY_BASE_MS: "10",
      UPSTREAM_RETRY_MAX_MS: "100",
      UPSTREAM_BREAKER_THRESHOLD: "3",
      UPSTREAM_BREAKER_RESET_MS: "500",
      AUTH_TENANT_CLAIM: "tenant.alias",
      EXPORT_CSV_BOM: "FALSE",
    });
    expect(config).toMatchObject({
      auditApiBaseUrl: "http://localhost:8080/gw",
      maxRows: 10,
      pageSize: 5,
      concurrency: 4,
      deadlineMs: 1000,
      pageTimeoutMs: 200,
      retries: 0,
      retryBaseMs: 10,
      retryMaxMs: 100,
      breakerThreshold: 3,
      breakerResetMs: 500,
      tenantClaim: "tenant.alias",
      csvBom: false,
    });
  });

  it("names every wrong setting at once", () => {
    const found = problems({
      AUDIT_API_BASE_URL: "ftp://x",
      EXPORT_MAX_ROWS: "0",
      EXPORT_PAGE_SIZE: "101",
      EXPORT_CONCURRENCY: "0",
      EXPORT_DEADLINE_MS: String(MAX_DEADLINE_MS + 1),
      UPSTREAM_RETRIES: "-1",
      UPSTREAM_BREAKER_THRESHOLD: "many",
      EXPORT_CSV_BOM: "yes",
    });
    expect(found).toHaveLength(8);
    expect(found.map((text) => text.split(" ")[0])).toEqual([
      "AUDIT_API_BASE_URL",
      "EXPORT_MAX_ROWS",
      "EXPORT_PAGE_SIZE",
      "EXPORT_CONCURRENCY",
      "EXPORT_DEADLINE_MS",
      "UPSTREAM_RETRIES",
      "UPSTREAM_BREAKER_THRESHOLD",
      "EXPORT_CSV_BOM",
    ]);
  });

  it("requires the address and refuses one with credentials, a query or a fragment", () => {
    expect(problems({})[0]).toMatch(/AUDIT_API_BASE_URL is required/);
    for (const value of ["not a url", "https://user:pw@gateway.example", "https://gateway.example/?a=1", "https://gateway.example/#x"]) {
      expect(problems({ AUDIT_API_BASE_URL: value })[0]).toMatch(/AUDIT_API_BASE_URL must be an http\(s\) address/);
    }
  });

  it("never puts a setting value into the error text", () => {
    try {
      loadConfig({ AUDIT_API_BASE_URL: "https://user:topsecret@gateway.example" });
    } catch (error) {
      expect((error as Error).message).not.toContain("topsecret");
    }
  });
});

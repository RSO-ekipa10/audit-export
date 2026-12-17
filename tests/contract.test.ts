import { describe, expect, it } from "vitest";
import { EXPOSED_HEADERS, ExportProblem } from "../src/problems.js";
import { EXPORT_PARAMETERS, parseExportQuery } from "../src/query.js";
import { exportContract } from "./support/contracts.js";
import { EXPORT_PATH, problemOf } from "./support/harness.js";
import { scenarios } from "./support/scenarios.js";

// contracts/openapi.yaml is what a client of the endpoint reads. These tests keep the function equal to it: the query
// it accepts, and every answer it can give.

const operation = exportContract.operation(EXPORT_PATH, "GET");

function accepted(query: string): boolean {
  try {
    parseExportQuery(new URLSearchParams(query));
    return true;
  } catch (error) {
    if (error instanceof ExportProblem) return false;
    throw error;
  }
}
const allowed = (query: string): boolean => exportContract.queryErrors(EXPORT_PATH, "GET", new URLSearchParams(query)).length === 0;
const repeated = (count: number): string => Array.from({ length: count }, (_, index) => `type=t${index}`).join("&");

describe("the contract of the endpoint", () => {
  it("is one GET that takes the caller's bearer token", () => {
    expect(Object.keys(exportContract.document["paths"])).toEqual([EXPORT_PATH]);
    expect(Object.keys(exportContract.document["paths"][EXPORT_PATH])).toEqual(["get"]);
    expect(exportContract.document["security"]).toEqual([{ bearerAuth: [] }]);
    expect(exportContract.document["components"].securitySchemes.bearerAuth).toMatchObject({ type: "http", scheme: "bearer" });
  });

  it("lists exactly the query parameters the function accepts", () => {
    expect(exportContract.queryParameters(EXPORT_PATH, "GET")).toEqual(EXPORT_PARAMETERS);
  });

  it.each([
    ["", true],
    ["format=csv", true],
    ["format=jsonl", true],
    ["format=xlsx", false],
    ["format=", false],
    ["format=csv&format=csv", false],
    ["type=a.v1&type=b.v1,c.v1", true],
    [repeated(20), true],
    [repeated(21), false],
    ["type=", false],
    [`type=${"x".repeat(256)}`, false],
    ["from=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00%2B01:00", true],
    ["from=2026-03-01", false],
    ["from=2026-03-01T00:00:00", false],
    ["to=2026-02-30T00:00:00Z", false],
    ["to=2026-03-01T00:00:00Z&to=2026-03-02T00:00:00Z", false],
    ["actor=u1&subject=m1&correlationId=c1", true],
    [`subject=${"s".repeat(255)}`, true],
    [`subject=${"s".repeat(256)}`, false],
    ["actor=", false],
    ["actor=a&actor=b", false],
    ["limit=10", false],
    ["cursor=abc", false],
    ["tenant=other", false],
  ])("and the function agree on the query %j: %s", (query, ok) => {
    expect(accepted(query)).toBe(ok);
    expect(allowed(query)).toBe(ok);
  });

  it.each(scenarios)("describes the answer for $name: status, media type, headers and body", async (scenario) => {
    const result = await scenario.run();

    expect(result.status).toBe(scenario.status);
    expect(exportContract.answers(EXPORT_PATH, "GET", result.status)).toBe(true);
    expect(exportContract.mediaTypes(EXPORT_PATH, "GET", result.status)).toContain(result.headers["content-type"]?.split(";")[0]);
    expect(exportContract.headerErrors(EXPORT_PATH, "GET", result.status, result.headers)).toEqual([]);
    if (scenario.code !== undefined) {
      const body = problemOf(result);
      expect(exportContract.bodyErrors(EXPORT_PATH, "GET", result.status, body)).toEqual([]);
      expect(body).toMatchObject({ status: result.status, code: scenario.code });
    }
  });

  it("promises no status the function never answers", () => {
    const answered = new Set(scenarios.map((scenario) => String(scenario.status)));
    expect(Object.keys(operation.responses).sort()).toEqual([...answered].sort());
  });

  it("describes every header the function lets a page of another origin read", () => {
    const described = new Set(Object.keys(operation.responses).flatMap((status) => exportContract.headers(EXPORT_PATH, "GET", Number(status))));
    for (const name of EXPOSED_HEADERS.toLowerCase().split(", ")) expect(described).toContain(name);
  });
});

describe("the check against the contract", () => {
  it("notices a header that is missing, one too many and a value off its schema", () => {
    const headers = { "x-correlation-id": "has a space", "cache-control": "no-store", "x-debug": "1" };
    expect(exportContract.headerErrors(EXPORT_PATH, "GET", 400, headers)).toEqual([
      "access-control-expose-headers: required",
      expect.stringMatching(/^x-correlation-id: .*pattern/),
      "x-debug: not a header of the 400 answer",
    ]);
  });

  it("notices a problem body that is not one, and a status the contract does not have", () => {
    const errors = exportContract.bodyErrors(EXPORT_PATH, "GET", 400, { type: "about:blank", title: "Bad Request", status: 400 });
    expect(errors.join("; ")).toMatch(/detail.*instance.*code/);
    expect(errors.join("; ")).toMatch(/pattern/);
    expect(exportContract.answers(EXPORT_PATH, "GET", 418)).toBe(false);
    expect(exportContract.headerErrors(EXPORT_PATH, "GET", 418, {})).toEqual(["GET /api/audit-export has no 418 answer in the contract"]);
  });
});

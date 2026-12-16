import { describe, expect, it } from "vitest";
import { ExportProblem } from "../src/problems.js";
import { parseExportQuery } from "../src/query.js";

const parse = (query: string) => parseExportQuery(new URLSearchParams(query));

function problemOf(query: string): ExportProblem {
  let caught: unknown;
  try {
    parse(query);
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof ExportProblem)) throw new Error(`"${query}" was not refused`);
  return caught;
}

const refusedFields = (query: string): string[] => problemOf(query).errors.map((error) => error.field);
const typeList = (count: number, prefix = "t"): string[] => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

describe("the format", () => {
  it("is CSV unless the caller asks for JSON Lines", () => {
    expect(parse("")).toEqual({ format: "csv", filters: [], filterNames: [] });
    expect(parse("format=csv").format).toBe("csv");
    expect(parse("format=jsonl").format).toBe("jsonl");
  });

  it.each(["format=xlsx", "format=CSV", "format=", "format=csv&format=jsonl"])("refuses %s", (query) => {
    expect(refusedFields(query)).toEqual(["format"]);
  });
});

describe("the filters", () => {
  it("go to the audit service in one fixed order, whatever order the caller used", () => {
    const query = parse("subject=m1&to=2026-03-02T00:00:00Z&actor=u1&type=a.v1,b.v1&correlationId=c1&from=2026-03-01T00:00:00%2B01:00&type=c.v1");

    expect(query.filters).toEqual([
      ["type", "a.v1,b.v1"],
      ["type", "c.v1"],
      ["from", "2026-03-01T00:00:00+01:00"],
      ["to", "2026-03-02T00:00:00Z"],
      ["correlationId", "c1"],
      ["actor", "u1"],
      ["subject", "m1"],
    ]);
    expect(query.filterNames).toEqual(["type", "from", "to", "correlationId", "actor", "subject"]);
  });

  it("names only the filters that are set", () => {
    expect(parse("actor=u1&format=jsonl").filterNames).toEqual(["actor"]);
  });

  it.each(["actor", "subject", "correlationId", "from", "to"])("take %s once and never empty", (name) => {
    const value = name === "from" || name === "to" ? "2026-03-01T00:00:00Z" : "x";
    expect(refusedFields(`${name}=`)).toEqual([name]);
    expect(refusedFields(`${name}=${value}&${name}=${value}`)).toEqual([name]);
    expect(problemOf(`${name}=`).errors[0]?.message).toBe("must not be empty");
    expect(problemOf(`${name}=${value}&${name}=${value}`).errors[0]?.message).toBe("must be given once");
  });

  it("hold a text filter to 255 characters", () => {
    expect(parse(`subject=${"s".repeat(255)}`).filters).toEqual([["subject", "s".repeat(255)]]);
    const tooLong = ["subject", "actor", "correlationId"].map((name) => `${name}=${"x".repeat(256)}`).join("&");
    expect(refusedFields(tooLong)).toEqual(["correlationId", "actor", "subject"]);
  });
});

describe("a name the export does not know", () => {
  it("is refused, with the reason for the paging parameters", () => {
    const problem = problemOf("limit=10&tenant=x&cursor=abc&format=csv");

    expect(problem).toMatchObject({ status: 400, code: "validation_failed" });
    expect(problem.errors).toEqual([
      { field: "limit", message: "is not accepted: the export pages through the log by itself" },
      { field: "tenant", message: "is not a parameter of this export" },
      { field: "cursor", message: "is not accepted: the export pages through the log by itself" },
    ]);
    expect(problem.message).toBe(`The request is invalid: ${problem.errors.map((error) => `${error.field} ${error.message}`).join("; ")}`);
  });

  it("is named once, however often it comes", () => {
    expect(refusedFields("x=1&x=2&Format=csv")).toEqual(["x", "Format"]);
  });
});

describe("from and to", () => {
  it.each([
    "2026-03-01T00:00:00Z",
    "2026-03-01t00:00:00.250z",
    "2026-03-01 00:00:00Z",
    "2026-03-01T00:00:00+01:00",
    "2026-03-01T00:00:00-0530",
    "2026-03-01T00:00:00+01",
    "2024-02-29T23:59:59Z",
    "2000-02-29T00:00:00Z",
  ])("accept %s", (value) => {
    expect(parseExportQuery(new URLSearchParams({ from: value, to: value })).filters).toEqual([
      ["from", value],
      ["to", value],
    ]);
  });

  it.each([
    ["a date without a time", "2026-03-01"],
    ["a time without a zone", "2026-03-01T00:00:00"],
    ["month 13", "2026-13-01T00:00:00Z"],
    ["month 0", "2026-00-10T00:00:00Z"],
    ["day 0", "2026-03-00T00:00:00Z"],
    ["30 February", "2026-02-30T00:00:00Z"],
    ["29 February outside a leap year", "2025-02-29T00:00:00Z"],
    ["29 February 1900", "1900-02-29T00:00:00Z"],
    ["hour 24", "2026-03-01T24:00:00Z"],
    ["minute 60", "2026-03-01T00:60:00Z"],
    ["a leap second", "2026-03-01T23:59:60Z"],
    ["a zone of 24 hours", "2026-03-01T00:00:00+24:00"],
    ["a zone of 60 minutes", "2026-03-01T00:00:00+01:60"],
    ["words", "yesterday"],
  ])("refuse %s", (_name, value) => {
    expect(refusedFields(new URLSearchParams({ from: value }).toString())).toEqual(["from"]);
    expect(refusedFields(new URLSearchParams({ to: value }).toString())).toEqual(["to"]);
  });
});

describe("type", () => {
  it("is forwarded as it was sent, repeated or as a comma list", () => {
    expect(parse("type=a&type=b,c").filters).toEqual([
      ["type", "a"],
      ["type", "b,c"],
    ]);
  });

  it("allows 20 distinct event types and refuses the 21st, repeated or listed", () => {
    expect(parse(`type=${typeList(20).join(",")}`).filters).toHaveLength(1);
    expect(parse(typeList(20).map((type) => `type=${type}`).join("&")).filters).toHaveLength(20);
    expect(refusedFields(`type=${typeList(21).join(",")}`)).toEqual(["type"]);
    expect(refusedFields(typeList(21).map((type) => `type=${type}`).join("&"))).toEqual(["type"]);
    expect(refusedFields(`type=${typeList(15).join(",")}&type=${typeList(6, "u").join(",")}`)).toEqual(["type"]);
  });

  // The audit service trims the parts of a list and drops empty ones and repeats before it counts.
  it("counts a list the way the audit service does", () => {
    expect(parse("type=a,").filters).toEqual([["type", "a,"]]);
    expect(parse("type=a,,b").filters).toEqual([["type", "a,,b"]]);
    expect(parse("type=,").filters).toEqual([["type", ","]]);
    expect(parse(`type=${[...typeList(20), "", " t3 ", "t4"].join(",")}`).filters).toHaveLength(1);
    expect(parse(`type=${typeList(20).join(",")}&type=${typeList(20).join(",")}`).filters).toHaveLength(2);
    expect(refusedFields(`type=${typeList(21).join(",")},`)).toEqual(["type"]);
  });

  it("never sends more values than the contract takes, even of one type", () => {
    const repeated = Array.from({ length: 21 }, () => "type=a").join("&");
    expect(refusedFields(repeated)).toEqual(["type"]);
  });

  it("refuses an empty value and one longer than 255 characters", () => {
    expect(refusedFields("type=")).toEqual(["type"]);
    expect(refusedFields("type=a&type=")).toEqual(["type"]);
    expect(refusedFields(`type=${"x".repeat(256)}`)).toEqual(["type"]);
    expect(parse(`type=${"x".repeat(255)}`).filters).toHaveLength(1);
  });
});

describe("several mistakes", () => {
  it("are all reported in one answer", () => {
    const problem = problemOf("format=xml&from=nope&limit=1&actor=&type=");
    expect(problem.errors.map((error) => error.field).sort()).toEqual(["actor", "format", "from", "limit", "type"]);
    expect(problem.message).toMatch(/^The request is invalid: limit /);
  });
});

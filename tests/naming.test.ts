import { describe, expect, it } from "vitest";
import { correlationIdOf } from "../src/correlation.js";
import { exportFileName, sanitizeAlias, tenantAliasOf } from "../src/naming.js";
import { makeToken } from "./support/fake-audit.js";

const tokenWithPayload = (payload: string): string => `header.${Buffer.from(payload).toString("base64url")}.signature`;

describe("the tenant alias of a token", () => {
  it("is the one organization, in every shape the claim can have", () => {
    expect(tenantAliasOf(makeToken(), "organization")).toBe("acme-co");
    expect(tenantAliasOf(makeToken({ organization: { "acme-co": { id: "1", groups: ["/trader"] } } }), "organization")).toBe("acme-co");
    expect(tenantAliasOf(makeToken({ organization: ["acme-co"] }), "organization")).toBe("acme-co");
    expect(tenantAliasOf(makeToken({ organization: "acme-co" }), "organization")).toBe("acme-co");
  });

  it("is found under a nested claim by its dot path", () => {
    expect(tenantAliasOf(makeToken({ tenant: { alias: ["x1"] } }), "tenant.alias")).toBe("x1");
    expect(tenantAliasOf(makeToken({ tenant: "flat" }), "tenant.alias")).toBeNull();
  });

  it.each([
    ["no such claim", makeToken({})],
    ["two organizations in a list", makeToken({ organization: ["a", "b"] })],
    ["two organizations in an object", makeToken({ organization: { a: {}, b: {} } })],
    ["no organization", makeToken({ organization: {} })],
    ["a claim that is no text", makeToken({ organization: [7] })],
    ["a number for a claim", makeToken({ organization: 7 })],
    ["no token at all", "not-a-token"],
    ["three parts that are no JSON", "a.b.c"],
    ["a payload that is a list", tokenWithPayload("[1]")],
    ["a payload that is a number", tokenWithPayload("42")],
    ["four parts", `${makeToken()}.more`],
  ])("is unknown for %s", (_name, token) => {
    expect(tenantAliasOf(token, "organization")).toBeNull();
  });
});

describe("a clean alias", () => {
  it.each([
    ["acme-co", "acme-co"],
    ["Acme_Co.2", "Acme_Co.2"],
    ["64ed8860-31a8-43f6-bafc-bef3d4b1f415", "64ed8860-31a8-43f6-bafc-bef3d4b1f415"],
    ["../../etc/passwd", "etc-passwd"],
    ['evil"; filename="x.exe', "evil-filename-x.exe"],
    ["a\r\nSet-Cookie: x=1", "a-Set-Cookie-x-1"],
    ["a - b", "a-b"],
    ["Črna šola", "Crna-sola"],
    ["...hidden", "hidden"],
    ["trailing.-_", "trailing"],
    ["   ", "tenant"],
    ["", "tenant"],
    [null, "tenant"],
    ["日本語", "tenant"],
  ])("is made of %j as %j", (alias, expected) => {
    expect(sanitizeAlias(alias)).toBe(expected);
  });

  it("is cut to 48 characters and does not end in a separator after the cut", () => {
    expect(sanitizeAlias("x".repeat(200))).toBe("x".repeat(48));
    expect(sanitizeAlias(`${"a".repeat(47)}-bbbbbb`)).toBe("a".repeat(47));
  });
});

describe("the file name", () => {
  const noon = new Date("2026-03-11T12:00:00Z");

  it("holds the alias, the day and the format", () => {
    expect(exportFileName("acme-co", noon, "csv", false)).toBe("audit-acme-co-2026-03-11.csv");
    expect(exportFileName("acme-co", noon, "jsonl", false)).toBe("audit-acme-co-2026-03-11.jsonl");
  });

  it("takes the day in UTC, wherever the machine or the caller is", () => {
    expect(exportFileName("a", new Date("2026-03-11T23:30:00-02:00"), "csv", false)).toBe("audit-a-2026-03-12.csv");
  });

  it("says in the name when the row cap cut the file", () => {
    expect(exportFileName("acme-co", noon, "csv", true)).toBe("audit-acme-co-2026-03-11-truncated.csv");
  });

  it("cleans the alias, and does without one when the token names none", () => {
    expect(exportFileName("../Evil Co", noon, "csv", false)).toBe("audit-Evil-Co-2026-03-11.csv");
    expect(exportFileName(null, noon, "jsonl", true)).toBe("audit-tenant-2026-03-11-truncated.jsonl");
  });
});

describe("the correlation id", () => {
  const fresh = (): string => "fresh";

  it("is the caller's when that is short and harmless", () => {
    expect(correlationIdOf("req-123.abc:9_x", fresh)).toBe("req-123.abc:9_x");
    expect(correlationIdOf("  padded  ", fresh)).toBe("padded");
    expect(correlationIdOf("x".repeat(128), fresh)).toBe("x".repeat(128));
  });

  it.each([null, undefined, "", "   ", "x".repeat(129), "a b", "a\r\nX-Evil: 1", "<script>", "é", "a,b"])("is a fresh one instead of %j", (header) => {
    expect(correlationIdOf(header, fresh)).toBe("fresh");
  });

  it("is a UUID when nothing else makes it", () => {
    expect(correlationIdOf(null)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

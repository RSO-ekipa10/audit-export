import type { ExportFormat } from "./query.js";

// The name the file is saved under: audit-<tenant alias>-<UTC date>[-truncated].<csv|jsonl>.
// The alias comes from the organization claim of the token, read without checking the signature. That is enough only
// because the name is decoration and is built after the audit service accepted the very same token. It is cleaned all
// the same: the token arrives in a header the caller writes.

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The one organization alias the token names, or null: no such claim, several organizations, or not a JWT at all. */
export function tenantAliasOf(token: string, claimPath: string): string | null {
  const segments = token.split(".");
  if (segments.length !== 3) return null;
  let claim: unknown;
  try {
    claim = JSON.parse(Buffer.from(segments[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return null;
  }
  for (const key of claimPath.split(".")) claim = isRecord(claim) ? claim[key] : undefined;

  // The identity provider writes the claim as an object keyed by alias; a list of aliases or a plain one also count.
  const aliases: unknown[] = isRecord(claim) ? Object.keys(claim) : Array.isArray(claim) ? claim : [claim];
  const [alias] = aliases;
  return aliases.length === 1 && typeof alias === "string" ? alias : null;
}

const ALIAS_MAX = 48;
const SEPARATORS_AT_THE_ENDS = /^[._-]+|[._-]+$/g;

/** Letters, digits, dot, underscore and hyphen only; never empty, never a hidden or a path-like name. */
export function sanitizeAlias(alias: string | null): string {
  const unaccented = (alias ?? "").normalize("NFKD").replace(/\p{M}/gu, "");
  const safe = unaccented.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(SEPARATORS_AT_THE_ENDS, "");
  return safe.slice(0, ALIAS_MAX).replace(SEPARATORS_AT_THE_ENDS, "") || "tenant";
}

export function exportFileName(alias: string | null, at: Date, format: ExportFormat, truncated: boolean): string {
  const utcDay = at.toISOString().slice(0, 10);
  return `audit-${sanitizeAlias(alias)}-${utcDay}${truncated ? "-truncated" : ""}.${format}`;
}

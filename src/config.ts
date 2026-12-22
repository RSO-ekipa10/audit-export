// App settings of the function (environment variables). None of them is a secret: the caller's own token is the only
// credential, and it is never stored.

export interface Config {
  /** Public address of the gateway, without a trailing slash (AUDIT_API_BASE_URL). */
  auditApiBaseUrl: string;
  /** Hard cap on the rows of one export (EXPORT_MAX_ROWS). */
  maxRows: number;
  /** Entries asked for per upstream page, 1 to 100 as the contract allows (EXPORT_PAGE_SIZE). */
  pageSize: number;
  /** Exports under way at once on one instance; one more is refused (EXPORT_CONCURRENCY). */
  concurrency: number;
  /** Deadline of a whole export; stays below the function timeout of host.json (EXPORT_DEADLINE_MS). */
  deadlineMs: number;
  /** Timeout of one upstream page request (UPSTREAM_PAGE_TIMEOUT_MS). */
  pageTimeoutMs: number;
  /** Retries after the first try of a page (UPSTREAM_RETRIES). */
  retries: number;
  /** First backoff delay, and the longest wait between tries, which is also the longest Retry-After honoured. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** Failures in a row that open the circuit breaker, and how long it then stays open (UPSTREAM_BREAKER_*). */
  breakerThreshold: number;
  breakerResetMs: number;
  /** Dot path of the tenant claim in the token; only names the file (AUTH_TENANT_CLAIM). */
  tenantClaim: string;
  /** Start a CSV file with a UTF-8 byte order mark, so spreadsheets read it as UTF-8 (EXPORT_CSV_BOM). */
  csvBom: boolean;
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid app settings: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

/** Longest deadline: below the function timeout of host.json (225 s), itself below the 230 s at which the platform cuts an HTTP request. */
export const MAX_DEADLINE_MS = 220_000;

export function loadConfig(env: Env): Config {
  const problems: string[] = [];

  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < min || value > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max}`);
      return fallback;
    }
    return value;
  };

  const flag = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return fallback;
    if (raw === "true" || raw === "false") return raw === "true";
    problems.push(`${name} must be true or false`);
    return fallback;
  };

  const baseUrl = ((): string => {
    const raw = env["AUDIT_API_BASE_URL"]?.trim();
    if (!raw) {
      problems.push("AUDIT_API_BASE_URL is required (the public address of the gateway)");
      return "";
    }
    try {
      const url = new URL(raw);
      // Credentials would end up in logs; a query or fragment would break the paths appended to it.
      if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
        throw new TypeError("not a plain http(s) address");
      }
      return raw.replace(/\/+$/, "");
    } catch {
      problems.push("AUDIT_API_BASE_URL must be an http(s) address without credentials, query or fragment");
      return "";
    }
  })();

  const config: Config = {
    auditApiBaseUrl: baseUrl,
    maxRows: integer("EXPORT_MAX_ROWS", 50_000, 1, 1_000_000),
    pageSize: integer("EXPORT_PAGE_SIZE", 100, 1, 100),
    concurrency: integer("EXPORT_CONCURRENCY", 10, 1, 100),
    deadlineMs: integer("EXPORT_DEADLINE_MS", 180_000, 1, MAX_DEADLINE_MS),
    pageTimeoutMs: integer("UPSTREAM_PAGE_TIMEOUT_MS", 15_000, 1, 120_000),
    retries: integer("UPSTREAM_RETRIES", 2, 0, 5),
    retryBaseMs: integer("UPSTREAM_RETRY_BASE_MS", 250, 0, 10_000),
    retryMaxMs: integer("UPSTREAM_RETRY_MAX_MS", 10_000, 0, 60_000),
    breakerThreshold: integer("UPSTREAM_BREAKER_THRESHOLD", 5, 1, 100),
    breakerResetMs: integer("UPSTREAM_BREAKER_RESET_MS", 30_000, 1, 600_000),
    tenantClaim: env["AUTH_TENANT_CLAIM"]?.trim() || "organization",
    csvBom: flag("EXPORT_CSV_BOM", true),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}

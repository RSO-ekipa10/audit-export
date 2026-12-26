import { bulkhead, isBrokenCircuitError, isBulkheadRejectedError } from "cockatiel";
import type { IPolicy } from "cockatiel";
import type { Config } from "./config.js";
import { correlationIdOf } from "./correlation.js";
import { writeCsv } from "./csv.js";
import { writeJsonLines } from "./jsonl.js";
import { exportFileName, tenantAliasOf } from "./naming.js";
import { collectEntries } from "./pager.js";
import { ExportProblem, commonHeaders, problemResult } from "./problems.js";
import type { HttpResult } from "./problems.js";
import { parseExportQuery } from "./query.js";
import type { ExportFormat } from "./query.js";
import { UpstreamBadResponse, UpstreamBusy, UpstreamRejected, UpstreamTransient } from "./upstream.js";
import type { AuditEntry, PageSource } from "./upstream.js";

// GET /api/audit-export from the request to the answer: the audit log of the caller's tenant as one file. The function
// keeps no data and decides nothing about access. It hands the caller's bearer token to the audit service (through the
// gateway), which answers for the tenant and the tenant-admin role. Nothing here knows the Functions host, so the whole
// flow runs in unit tests.

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface ExportRequest {
  /** The path of the request; it becomes the `instance` of a problem. */
  path: string;
  query: URLSearchParams;
  authorization: string | null;
  correlationId: string | null;
}

export interface ExportDeps {
  config: Config;
  source: PageSource;
  /** Shared by all exports of the instance. */
  limit: IPolicy;
  logger: Logger;
  now?: () => Date;
  newId?: () => string;
}

/**
 * Every export holds its whole file in memory and asks audit for one page at a time, so this limits both. Nobody waits
 * for a place: exports take seconds to minutes, and a waiting caller would run into the deadline.
 */
export const exportLimit = (config: Config): IPolicy => bulkhead(config.concurrency, 0);

/** How long a caller refused for want of a place is asked to wait. */
const PLACE_RETRY_MS = 10_000;

const FILES: Record<ExportFormat, { contentType: string; write(entries: readonly AuditEntry[], config: Config): string }> = {
  csv: { contentType: "text/csv; charset=utf-8", write: (entries, config) => writeCsv(entries, { bom: config.csvBom }) },
  jsonl: { contentType: "application/x-ndjson; charset=utf-8", write: (entries) => writeJsonLines(entries) },
};

const BEARER = /^Bearer[ \t]+([A-Za-z0-9._~+/=-]{1,8192})$/i;

/** The token of `Authorization: Bearer <token>`. Any other form of the header is a 401. */
function bearerToken(header: string | null): string {
  const token = BEARER.exec(header?.trim() ?? "")?.[1];
  if (token !== undefined) return token;
  throw new ExportProblem(401, "unauthorized", "A bearer token is required: Authorization: Bearer <token>", [], { "www-authenticate": "Bearer" });
}

/** Retry-After counts whole seconds; a wait is never rounded down to "now". */
const retryAfter = (ms: number | undefined): Record<string, string> => (ms === undefined ? {} : { "retry-after": String(Math.max(1, Math.ceil(ms / 1000))) });

/** A final no of the audit service: the caller gets its status and its code, and nothing else it did not say itself. */
function passedOn({ status, problem, wwwAuthenticate }: UpstreamRejected): ExportProblem {
  const { code, detail, errors } = problem;
  switch (status) {
    case 400:
      return new ExportProblem(400, code ?? "validation_failed", detail ?? "The audit service refused the filters", errors);
    case 401:
      return new ExportProblem(401, code ?? "unauthorized", detail ?? "The bearer token was not accepted", [], { "www-authenticate": wwwAuthenticate ?? "Bearer" });
    case 403:
      return new ExportProblem(403, code ?? "forbidden", detail ?? "This token may not read the audit log; the tenant-admin role is needed");
    case 404:
      return new ExportProblem(404, code ?? "not_found", detail ?? "The audit service found nothing at its address");
    default:
      return new ExportProblem(502, "upstream_unexpected_status", `The audit service answered ${status}, which the export cannot use`);
  }
}

function outage({ reason, status, retryAfterMs, organizationScoped }: UpstreamTransient): ExportProblem {
  if (organizationScoped) {
    return new ExportProblem(503, "upstream_unavailable", "The audit log of this tenant is not ready yet; try again shortly", [], retryAfter(retryAfterMs));
  }
  if (reason === "network") return new ExportProblem(502, "upstream_unreachable", "The audit service could not be reached");
  if (reason === "timeout") return new ExportProblem(502, "upstream_timeout", "The audit service did not answer in time");
  if (status !== 503) return new ExportProblem(502, "upstream_failed", `The audit service failed (${status})`, [], retryAfter(retryAfterMs));
  return new ExportProblem(503, "upstream_unavailable", "The audit service is not available right now; try again later", [], retryAfter(retryAfterMs));
}

/** Whatever ended an export, as a problem. `deadlinePassed` wins over the error the abort happened to surface as. */
function toProblem(error: unknown, config: Config, deadlinePassed: boolean): ExportProblem {
  if (error instanceof ExportProblem) return error;
  if (isBulkheadRejectedError(error)) {
    return new ExportProblem(503, "overloaded", "Too many exports are under way; try again shortly", [], retryAfter(PLACE_RETRY_MS));
  }
  if (deadlinePassed) {
    const seconds = Math.round(config.deadlineMs / 1000);
    return new ExportProblem(504, "export_deadline_exceeded", `The export did not finish within ${seconds} seconds. Narrow it with from, to or type.`);
  }
  if (error instanceof UpstreamRejected) return passedOn(error);
  if (error instanceof UpstreamTransient) return outage(error);
  if (error instanceof UpstreamBusy) {
    return new ExportProblem(503, "upstream_busy", "The audit service is busy; try again later", [], retryAfter(error.retryAfterMs));
  }
  if (error instanceof UpstreamBadResponse) {
    return new ExportProblem(502, "upstream_bad_response", "The audit service sent an answer that does not match its contract");
  }
  if (isBrokenCircuitError(error)) {
    const detail = "The audit service failed repeatedly; exports are paused for a short while";
    return new ExportProblem(503, "upstream_circuit_open", detail, [], retryAfter(config.breakerResetMs));
  }
  return new ExportProblem(500, "internal_error", "The export failed unexpectedly");
}

export async function handleExport(request: ExportRequest, deps: ExportDeps): Promise<HttpResult> {
  const { config, logger } = deps;
  const correlationId = correlationIdOf(request.correlationId, deps.newId);
  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(config.deadlineMs);

  try {
    // Who is asking comes before what is asked, as in the audit service.
    const token = bearerToken(request.authorization);
    const query = parseExportQuery(request.query);

    // The place is kept until the file is written, which holds the rows a second time.
    const { entries, truncated, pages, file, body } = await deps.limit.execute(async () => {
      const collected = await collectEntries(
        deps.source,
        {
          filters: query.filters,
          maxRows: config.maxRows,
          pageSize: config.pageSize,
          authorization: `Bearer ${token}`,
          correlationId,
          deadlineAt: startedAt + config.deadlineMs,
        },
        deadline,
      );
      const file = FILES[query.format];
      return { ...collected, file, body: file.write(collected.entries, config) };
    });

    // Read only now: the audit service has accepted this token, so its organization is one the caller may read.
    const alias = tenantAliasOf(token, config.tenantClaim);
    const fileName = exportFileName(alias, deps.now?.() ?? new Date(), query.format, truncated);

    logger.info("Audit export finished", {
      correlationId,
      format: query.format,
      filters: query.filterNames,
      rows: entries.length,
      pages,
      truncated,
      durationMs: Date.now() - startedAt,
    });

    return {
      status: 200,
      headers: {
        ...commonHeaders(correlationId),
        "content-type": file.contentType,
        "content-disposition": `attachment; filename="${fileName}"`,
        "x-content-type-options": "nosniff",
        // The cap is the only way a file ends early. It says so here and in its name; a whole file says "false".
        "x-export-rows": String(entries.length),
        "x-export-truncated": String(truncated),
      },
      body,
    };
  } catch (error) {
    const problem = toProblem(error, config, deadline.aborted);
    const outcome = { correlationId, status: problem.status, code: problem.code };
    if (problem.status < 500) logger.warn("Audit export refused", outcome);
    // Only the message of an unexpected error is logged. The request never is: it holds the token.
    else logger.error("Audit export failed", problem.status === 500 && error instanceof Error ? { ...outcome, cause: error.message } : outcome);
    return problemResult(problem, request.path, correlationId);
  }
}

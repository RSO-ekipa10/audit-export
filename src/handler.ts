import type { HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { ConfigError, loadConfig } from "./config.js";
import { correlationIdOf } from "./correlation.js";
import { exportLimit, handleExport } from "./export.js";
import type { ExportDeps, Logger } from "./export.js";
import { ExportProblem, problemResult } from "./problems.js";
import { UpstreamClient, upstreamOptionsOf } from "./upstream.js";

// The adapter between the Azure Functions host and the export (src/export.ts). Only this file and src/functions/ know
// the host library; the rest is plain TypeScript.

export interface HandlerOptions {
  /** The app settings; the environment of the process when left out. */
  env?: Readonly<Record<string, string | undefined>>;
  fetchFn?: typeof fetch;
  now?: () => Date;
  newId?: () => string;
}

export type ExportHandler = (request: HttpRequest, context: InvocationContext) => Promise<HttpResponseInit>;

export function createHandler(options: HandlerOptions = {}): ExportHandler {
  // Made on the first request and kept as long as the process lives: the settings, and what all exports on this instance
  // share, the limit on how many run at once and the one upstream client with its circuit breaker. Wrong settings are
  // read again on the next request.
  let ready: Pick<ExportDeps, "config" | "source" | "limit"> | undefined;

  const prepare = (): Pick<ExportDeps, "config" | "source" | "limit"> => {
    const config = loadConfig(options.env ?? process.env);
    return { config, source: new UpstreamClient({ ...upstreamOptionsOf(config), fetchFn: options.fetchFn }), limit: exportLimit(config) };
  };

  return async (request, context) => {
    const logger: Logger = {
      info: (message, data = {}) => context.log(message, data),
      warn: (message, data = {}) => context.warn(message, data),
      error: (message, data = {}) => context.error(message, data),
    };
    // request.query comes from the host's query map, which joins a repeated parameter (type=a&type=b) into one value.
    // The raw URL still has both.
    const url = new URL(request.url);
    const correlationId = request.headers.get("x-correlation-id");

    try {
      ready ??= prepare();
    } catch (error) {
      // A ConfigError names the settings at fault and never a value, so its message can go to the log.
      logger.error("The function is not configured", { detail: error instanceof ConfigError ? error.message : "unknown" });
      const problem = new ExportProblem(500, "misconfigured", "The export is not configured");
      return problemResult(problem, url.pathname, correlationIdOf(correlationId, options.newId));
    }

    const deps: ExportDeps = { ...ready, logger, now: options.now, newId: options.newId };
    return handleExport({ path: url.pathname, query: url.searchParams, authorization: request.headers.get("authorization"), correlationId }, deps);
  };
}

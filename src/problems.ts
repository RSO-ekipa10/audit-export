import { STATUS_CODES } from "node:http";

// RFC 9457 problem details in the shape the Chance services share (type urn:chance:problem:<code>, title, status,
// detail, instance, code, errors). Whatever the function refuses or cannot do ends as one of these.

export const PROBLEM_CONTENT_TYPE = "application/problem+json";

export interface FieldError {
  field: string;
  message: string;
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: FieldError[];
}

/** An HTTP answer in plain parts, so that nothing but the adapter depends on the Functions host. */
export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** A failure that already knows its HTTP status, its code and the headers that go with it. */
export class ExportProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly errors: readonly FieldError[] = [],
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(detail);
    this.name = "ExportProblem";
  }
}

/** What a page of another origin may read from an answer; CORS hides every other header from it. */
export const EXPOSED_HEADERS = "Content-Disposition, X-Correlation-Id, X-Export-Rows, X-Export-Truncated, Retry-After";

/** The headers every answer carries, a file as much as a problem. */
export const commonHeaders = (correlationId: string): Record<string, string> => ({
  "cache-control": "no-store",
  "x-correlation-id": correlationId,
  "access-control-expose-headers": EXPOSED_HEADERS,
});

export function problemResult(error: ExportProblem, instance: string, correlationId: string): HttpResult {
  const problem: Problem = {
    type: `urn:chance:problem:${error.code.replaceAll("_", "-")}`,
    title: STATUS_CODES[error.status] ?? "Error",
    status: error.status,
    detail: error.message,
    instance,
    code: error.code,
    ...(error.errors.length > 0 ? { errors: [...error.errors] } : {}),
  };
  return {
    status: error.status,
    headers: { ...commonHeaders(correlationId), "content-type": PROBLEM_CONTENT_TYPE, ...error.headers },
    body: JSON.stringify(problem),
  };
}

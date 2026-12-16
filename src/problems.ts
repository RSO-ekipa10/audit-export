// RFC 9457 problem details in the shape the Chance services share (type urn:chance:problem:<code>, title, status,
// detail, instance, code, errors). Whatever the function refuses or cannot do ends as one of these.

export interface FieldError {
  field: string;
  message: string;
}

/** A failure that already knows its HTTP status and its code. */
export class ExportProblem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly errors: readonly FieldError[] = [],
  ) {
    super(detail);
    this.name = "ExportProblem";
  }
}

import { randomUUID } from "node:crypto";

// The caller's correlation id ends up in a header of every upstream request and in the logs, so it is kept only when
// it is short and made of harmless characters. Anything else is dropped for a fresh id and never travels on.
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function correlationIdOf(header: string | null | undefined, newId: () => string = randomUUID): string {
  const id = header?.trim() ?? "";
  return SAFE_ID.test(id) ? id : newId();
}

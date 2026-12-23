import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// An OpenAPI 3.1 document of contracts/ with the checks the tests need: a query against the parameters of an
// operation, and the headers and the body of an answer against one of its responses. OpenAPI 3.1 schemas are JSON
// Schema 2020-12, so Ajv takes them as they are.

export interface Contract {
  document: Record<string, any>;
  /** The operation as the document has it, or undefined. */
  operation(path: string, method: string): any;
  /** The names of the operation's query parameters, in the order of the document. */
  queryParameters(path: string, method: string): string[];
  /** Whether the operation lists an answer with this status. */
  answers(path: string, method: string, status: number): boolean;
  /** The media types that answer may have. */
  mediaTypes(path: string, method: string, status: number): string[];
  /** The names of the headers that answer lists, in lower case. */
  headers(path: string, method: string, status: number): string[];
  /** What a query breaks: unknown names, repeats, types, formats, limits. Empty when the contract allows it. */
  queryErrors(path: string, method: string, query: URLSearchParams): string[];
  /**
   * What the headers of an answer break: a required one that is missing, one the contract does not list, a value off
   * its schema. Content-Type is left out; `mediaTypes` is about that one.
   */
  headerErrors(path: string, method: string, status: number, headers: Record<string, string>): string[];
  /** The examples of that answer by media type; an empty list where the contract shows none. */
  examples(path: string, method: string, status: number): Record<string, unknown[]>;
  /** What a body breaks in the schema of that answer. Empty when it fits, or when the answer has no body schema. */
  bodyErrors(path: string, method: string, status: number, body: unknown): string[];
}

/** A value of a query or a header is text; a schema that wants a number or a boolean gets one where the text is one. */
function typed(schema: any, text: string | undefined): unknown {
  if ((schema?.type === "integer" || schema?.type === "number") && text !== undefined && text.trim() !== "") return Number(text);
  if (schema?.type === "boolean" && (text === "true" || text === "false")) return text === "true";
  return text;
}

export function openContract(file: string): Contract {
  const document = parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8")) as Record<string, any>;
  // OpenAPI words such as `explode` are no JSON Schema keywords, hence not strict.
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats.default(ajv);
  ajv.addSchema(document, file);

  const deref = (node: any): any => {
    if (typeof node?.$ref !== "string") return node;
    const keys = node.$ref.replace(/^#\//, "").split("/") as string[];
    return keys.reduce((at: any, key) => at?.[key], document);
  };

  // A schema cut out of the document keeps its "#/components/..." references; they are pointed back at the document.
  const errorsOf = (schema: unknown, value: unknown): string[] => {
    const rooted = JSON.parse(JSON.stringify(schema).replaceAll('"$ref":"#/', `"$ref":"${file}#/`));
    const validate = ajv.compile(rooted);
    if (validate(value)) return [];
    return (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`.trim());
  };

  const operation = (path: string, method: string): any => document["paths"]?.[path]?.[method.toLowerCase()];
  const answer = (path: string, method: string, status: number): any => deref(operation(path, method)?.responses?.[String(status)]);
  const queryParameters = (path: string, method: string): any[] =>
    ((operation(path, method)?.parameters ?? []) as any[]).map(deref).filter((parameter) => parameter.in === "query");

  return {
    document,
    operation,
    queryParameters: (path, method) => queryParameters(path, method).map((parameter) => parameter.name),
    answers: (path, method, status) => answer(path, method, status) !== undefined,
    mediaTypes: (path, method, status) => Object.keys(answer(path, method, status)?.content ?? {}),
    headers: (path, method, status) => Object.keys(answer(path, method, status)?.headers ?? {}).map((name) => name.toLowerCase()),

    examples(path, method, status) {
      const shown = ({ example, examples }: any): unknown[] => (examples ? Object.values<any>(examples).map(({ value }) => value) : example === undefined ? [] : [example]);
      return Object.fromEntries(Object.entries<any>(answer(path, method, status)?.content ?? {}).map(([type, media]) => [type, shown(media)]));
    },

    queryErrors(path, method, query) {
      if (!operation(path, method)) return [`${method} ${path} is not in the contract`];
      const parameters = queryParameters(path, method);
      const errors: string[] = [];
      for (const name of new Set(query.keys())) {
        const parameter = parameters.find((candidate) => candidate.name === name);
        if (!parameter) {
          errors.push(`${name}: not a parameter of ${method} ${path}`);
          continue;
        }
        const values = query.getAll(name);
        const schema = deref(parameter.schema);
        if (schema.type !== "array" && values.length > 1) errors.push(`${name}: given ${values.length} times`);
        const value = schema.type === "array" ? values : typed(schema, values[0]);
        errors.push(...errorsOf(parameter.schema, value).map((message) => `${name}: ${message}`));
      }
      for (const parameter of parameters) {
        if (parameter.required && !query.has(parameter.name)) errors.push(`${parameter.name}: required`);
      }
      return errors;
    },

    headerErrors(path, method, status, headers) {
      const found = answer(path, method, status);
      if (!found) return [`${method} ${path} has no ${status} answer in the contract`];
      const listed = new Map<string, any>(Object.entries(found.headers ?? {}).map(([name, header]) => [name.toLowerCase(), deref(header)]));
      const sent = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
      sent.delete("content-type");
      const errors: string[] = [];
      for (const [name, header] of listed) {
        if (header.required && !sent.has(name)) errors.push(`${name}: required`);
      }
      for (const [name, value] of sent) {
        const header = listed.get(name);
        if (!header) errors.push(`${name}: not a header of the ${status} answer`);
        else errors.push(...errorsOf(header.schema, typed(deref(header.schema), value)).map((message) => `${name}: ${message}`));
      }
      return errors;
    },

    bodyErrors(path, method, status, body) {
      const found = answer(path, method, status);
      if (!found) return [`${method} ${path} has no ${status} answer in the contract`];
      const content = found.content?.["application/json"] ?? found.content?.["application/problem+json"];
      return content?.schema ? errorsOf(content.schema, body) : [];
    },
  };
}

/** The copy of the audit service's contract: the truth for what may be sent to GET /v1/audit and what it answers. */
export const auditContract = openContract("audit.openapi.yaml");

/** The function's own contract: the truth for GET /api/audit-export. */
export const exportContract = openContract("openapi.yaml");

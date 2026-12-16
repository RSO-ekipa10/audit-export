import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

// An OpenAPI 3.1 document of contracts/ with the checks the tests need: a query against the parameters of an
// operation, and a body against the schema of one of its responses. OpenAPI 3.1 schemas are JSON Schema 2020-12, so
// Ajv takes them as they are.

export interface Contract {
  document: Record<string, any>;
  /** The operation as the document has it, or undefined. */
  operation(path: string, method: string): any;
  /** Whether the operation lists an answer with this status. */
  answers(path: string, method: string, status: number): boolean;
  /** What a query breaks: unknown names, repeats, types, formats, limits. Empty when the contract allows it. */
  queryErrors(path: string, method: string, query: URLSearchParams): string[];
  /** What a body breaks in the schema of that answer. Empty when it fits, or when the answer has no body schema. */
  bodyErrors(path: string, method: string, status: number, body: unknown): string[];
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

  return {
    document,
    operation,
    answers: (path, method, status) => answer(path, method, status) !== undefined,

    queryErrors(path, method, query) {
      const found = operation(path, method);
      if (!found) return [`${method} ${path} is not in the contract`];
      const parameters: any[] = (found.parameters ?? []).map(deref).filter((parameter: any) => parameter.in === "query");
      const errors: string[] = [];
      for (const name of new Set(query.keys())) {
        const parameter = parameters.find((candidate) => candidate.name === name);
        if (!parameter) {
          errors.push(`${name}: not a parameter of ${method} ${path}`);
          continue;
        }
        const values = query.getAll(name);
        const { type } = parameter.schema;
        if (type !== "array" && values.length > 1) errors.push(`${name}: given ${values.length} times`);
        const value = type === "array" ? values : type === "integer" ? Number(values[0]) : values[0];
        errors.push(...errorsOf(parameter.schema, value).map((message) => `${name}: ${message}`));
      }
      for (const parameter of parameters) {
        if (parameter.required && !query.has(parameter.name)) errors.push(`${parameter.name}: required`);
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

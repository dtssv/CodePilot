// HTTP headers mirrored from JSON-RPC request bodies on the 2026-07-28
// stateless revision: `Mcp-Method`, `Mcp-Name`, and `Mcp-Param-*` for tool
// arguments the input schema marks with `x-mcp-header`. Servers on HTTP use
// them for routing and caching without parsing the body; a mismatch between
// header and body arguments is the protocol error -32020.

export interface ToolHeaderBinding {
  /** Path through `properties` to the annotated argument. */
  path: string[];
  /** Header name part after `Mcp-Param-`. */
  header: string;
}

export type ToolHeaderBindings =
  | { kind: "valid"; bindings: ToolHeaderBinding[] }
  | { kind: "invalid"; reason: string };

const HEADER_ANNOTATION = "x-mcp-header";
const BASE64_SENTINEL = /^=\?base64\?.*\?=$/s;
// RFC 9110 token characters.
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PRIMITIVE_TYPES = new Set(["string", "integer", "boolean"]);
// Input schemas come from the server; deeper nesting is not worth walking.
const MAX_SCHEMA_DEPTH = 64;
// Keywords whose values are instance data, not schemas, so an annotation key
// inside them is data, not an annotation.
const DATA_KEYWORDS = new Set(["const", "default", "enum", "examples"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Header value encoding: plain when the value is ASCII without leading or
 * trailing whitespace, else Base64 of its UTF-8 in the `=?base64?…?=` form.
 * Values already looking like that form are encoded too, so a server never
 * mistakes data for the encoding.
 */
export function encodeHeaderValue(value: string): string {
  let plain = value === value.trim() && !BASE64_SENTINEL.test(value);
  for (let i = 0; plain && i < value.length; i++) {
    const code = value.charCodeAt(i);
    plain = code >= 0x20 && code <= 0x7e;
  }
  return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** `Mcp-Method`, plus `Mcp-Name` for methods that name a tool, prompt, or resource. */
export function standardRequestHeaders(method: string, params: unknown): Record<string, string> {
  const headers: Record<string, string> = { "Mcp-Method": method };
  const name =
    method === "resources/read"
      ? isObject(params) && params.uri
      : (method === "tools/call" || method === "prompts/get") && isObject(params) && params.name;
  if (typeof name === "string") headers["Mcp-Name"] = encodeHeaderValue(name);
  return headers;
}

/**
 * Validate a tool input schema's `x-mcp-header` annotations (wire input from
 * the server). Valid only on string/integer/boolean properties reached from
 * the root through `properties` alone, with non-empty RFC-token names unique
 * ignoring case. HTTP clients must leave out tools whose annotations are
 * invalid — the server may reject calls whose mirrored headers are malformed.
 */
export function toolHeaderBindings(inputSchema: Record<string, unknown>): ToolHeaderBindings {
  const bindings: ToolHeaderBinding[] = [];
  const seen = new Set<string>();
  let problem: string | undefined;
  const readAnnotation = (schema: Record<string, unknown>): { kind: "valid"; header: string } | { kind: "invalid"; reason: string } => {
    const header = schema[HEADER_ANNOTATION];
    const invalid = (reason: string) => ({ kind: "invalid" as const, reason: `${HEADER_ANNOTATION} ${reason}` });
    if (typeof header !== "string" || header === "") return invalid("must be a non-empty string");
    if (!HEADER_TOKEN.test(header)) return invalid(`"${header}" is not a valid header name`);
    if (seen.has(header.toLowerCase())) return invalid(`"${header}" is not unique`);
    const types = Array.isArray(schema.type) ? schema.type.filter((t) => t !== "null") : [schema.type];
    if (types.length !== 1 || typeof types[0] !== "string" || !PRIMITIVE_TYPES.has(types[0] as string)) {
      return invalid(`"${header}" must be on a string, integer, or boolean property`);
    }
    return { kind: "valid", header };
  };
  const visit = (schema: unknown, path: string[] | undefined, depth: number): void => {
    if (problem || depth > MAX_SCHEMA_DEPTH) return;
    if (Array.isArray(schema)) {
      for (const item of schema) visit(item, undefined, depth + 1);
      return;
    }
    if (!isObject(schema)) return;
    if (HEADER_ANNOTATION in schema) {
      if (!path) {
        problem = `${HEADER_ANNOTATION} outside of nested properties`;
        return;
      }
      const annotation = readAnnotation(schema);
      if (annotation.kind === "invalid") {
        problem = annotation.reason;
        return;
      }
      seen.add(annotation.header.toLowerCase());
      bindings.push({ path, header: annotation.header });
    }
    for (const [key, value] of Object.entries(schema)) {
      if (key === "properties" && path && isObject(value)) {
        for (const [name, property] of Object.entries(value)) visit(property, [...path, name], depth + 1);
      } else if (key !== HEADER_ANNOTATION && !DATA_KEYWORDS.has(key)) {
        visit(value, undefined, depth + 1);
      }
    }
  };
  if (isObject(inputSchema.properties)) {
    for (const [name, property] of Object.entries(inputSchema.properties)) visit(property, [name], 1);
  }
  for (const [key, value] of Object.entries(inputSchema)) {
    if (key === HEADER_ANNOTATION) problem ??= `${HEADER_ANNOTATION} on the schema root`;
    else if (key !== "properties" && !DATA_KEYWORDS.has(key)) visit(value, undefined, 1);
  }
  return problem ? { kind: "invalid", reason: problem } : { kind: "valid", bindings };
}

/** `Mcp-Param-*` headers for a call. Absent, null, or non-primitive arguments get no header. */
export function toolParamHeaders(
  bindings: readonly ToolHeaderBinding[],
  args: Record<string, unknown> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const { path, header } of bindings) {
    let value: unknown = args;
    for (const key of path) value = isObject(value) ? value[key] : undefined;
    const encoded = paramHeaderValue(value);
    if (encoded !== undefined) headers[`Mcp-Param-${header}`] = encoded;
  }
  return headers;
}

function paramHeaderValue(value: unknown): string | undefined {
  if (typeof value === "string") return encodeHeaderValue(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isInteger(value)) return String(value);
  return undefined;
}

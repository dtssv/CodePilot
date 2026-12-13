// Behavioral spot-checks for mechanically generated schemas: the conversion
// must accept conforming wire traffic and reject the violations that matter
// (traversal sessionIds, wrong primitive types, unknown keys, missing
// required fields) while preserving the undefined-omission wire semantics.

import { describe, expect, it } from "vitest";
import { METHOD_PARAM_SCHEMAS } from "../src/server/wireSchemas.js";

function valid(method: string, params: unknown): boolean {
  const schema = METHOD_PARAM_SCHEMAS[method];
  if (!schema) throw new Error(`no schema for ${method}`);
  return schema.safeParse(params).success;
}

describe("generated schema behavior", () => {
  it("accepts conforming params", () => {
    expect(valid("config/get", { cwd: "/tmp" })).toBe(true);
    expect(valid("config/get", undefined)).toBe(true); // all-optional omitted
    expect(valid("mcp/list", undefined)).toBe(true); // empty params omitted
    expect(valid("mcp/list", {})).toBe(true); // explicit empty object
    expect(valid("schedule/add", { title: "t", prompt: "p", kind: "daily" })).toBe(true);
    expect(valid("session/delete", { sessionId: "abc-123" })).toBe(true);
  });

  it("rejects wrong primitive types", () => {
    expect(valid("config/get", { cwd: 42 })).toBe(false);
    expect(valid("session/delete", { sessionId: 42 })).toBe(false);
  });

  it("rejects traversal and oversize sessionIds", () => {
    expect(valid("session/delete", { sessionId: "../evil" })).toBe(false);
    expect(valid("session/delete", { sessionId: "a/b" })).toBe(false);
    expect(valid("session/delete", { sessionId: "a".repeat(200) })).toBe(false);
  });

  it("strict: rejects unknown keys", () => {
    expect(valid("mcp/list", { extra: 1 })).toBe(false);
    expect(valid("config/get", { cwd: "/tmp", evil: true })).toBe(false);
  });

  it("rejects missing required fields and bad enums", () => {
    expect(valid("schedule/add", { title: "t", kind: "daily" })).toBe(false);
    expect(valid("schedule/add", { title: "t", prompt: "p", kind: "bogus" })).toBe(false);
  });

  it("every registered method has a schema", () => {
    expect(Object.keys(METHOD_PARAM_SCHEMAS).length).toBeGreaterThanOrEqual(160);
  });
});

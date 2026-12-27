import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const schemaPath = join(fileURLToPath(new URL(".", import.meta.url)), "..", "schema", "wire.schema.json");

describe("committed wire.schema.json", () => {
  it("parses and defines InitializeParams / InitializeResult", () => {
    const doc = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      definitions?: Record<string, { type?: string }>;
      methods?: Record<string, { params?: unknown; result?: unknown }>;
      events?: Record<string, unknown>;
    };
    expect(doc.definitions?.InitializeParams?.type).toBe("object");
    expect(doc.definitions?.InitializeResult?.type).toBe("object");
    expect(doc.definitions?.InitializeParams?.properties).toMatchObject({
      protocolVersion: { type: "integer" },
      cwd: { type: "string" },
    });
  });

  it("exports every method request/response and every event payload", async () => {
    const doc = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      definitions?: Record<string, { type?: string }>;
      methods?: Record<string, { params?: unknown; result?: unknown }>;
      events?: Record<string, unknown>;
    };
    const { METHOD_PARAM_SCHEMAS, METHOD_RESULT_SCHEMAS, EVENT_SCHEMAS } = await import("../src/server/wireSchemas.js");
    expect(Object.keys(doc.methods ?? {}).sort()).toEqual(Object.keys(METHOD_PARAM_SCHEMAS).sort());
    expect(Object.keys(doc.events ?? {}).sort()).toEqual(Object.keys(EVENT_SCHEMAS).sort());
    for (const method of Object.keys(METHOD_PARAM_SCHEMAS)) {
      expect(doc.methods?.[method]?.params, `${method} params`).toBeTruthy();
      expect(doc.methods?.[method]?.result, `${method} result`).toBeTruthy();
    }
    for (const method of Object.keys(METHOD_RESULT_SCHEMAS)) {
      expect(doc.methods?.[method]?.result, `${method} result`).toBeTruthy();
    }
    for (const tag of Object.keys(EVENT_SCHEMAS)) {
      expect(doc.events?.[tag], `event ${tag}`).toBeTruthy();
    }
  });
});

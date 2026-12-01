import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const schemaPath = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "schema",
  "wire.schema.json",
);

describe("committed wire.schema.json", () => {
  it("parses and defines InitializeParams / InitializeResult", () => {
    const doc = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      definitions?: Record<string, { type?: string }>;
    };
    expect(doc.definitions?.InitializeParams?.type).toBe("object");
    expect(doc.definitions?.InitializeResult?.type).toBe("object");
    expect(doc.definitions?.InitializeParams?.properties).toMatchObject({
      protocolVersion: { type: "integer" },
      cwd: { type: "string" },
    });
  });
});
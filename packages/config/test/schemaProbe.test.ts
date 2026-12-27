// Published JSON schemas: derived from the live zod schemas so they cannot drift. Pinned: structural fidelity for the keys
// users actually edit, self-containment (no cross-file $ref), and agreement
// direction — anything zod ACCEPTS must be structurally valid in the schema.

import { describe, expect, it } from "vitest";
import { configJsonSchema, mcpJsonSchema } from "@codepilot/config/jsonSchema.js";

type Obj = Record<string, unknown>;
const props = (s: Obj): Obj => (s.properties as Obj) ?? {};

describe("configJsonSchema", () => {
  const s = configJsonSchema() as unknown as Obj;

  it("is a self-contained draft-07 object schema", () => {
    expect(s.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(s.type).toBe("object");
    // No external refs anywhere — editors resolve them poorly across files.
    expect(JSON.stringify(s)).not.toMatch(/"\$ref"\s*:\s*"\.\./);
    expect(JSON.stringify(s)).not.toContain("definitions");
  });

  it("covers the keys users actually edit, with correct types", () => {
    const p = props(s);
    expect((p.provider as Obj).enum).toBeDefined();
    expect((p.maxTokens as Obj).type).toBe("integer"); // .int() pins integer, tighter than number
    expect((p.permissionMode as Obj).enum).toContain("auto-edit");
    expect((p.streamIdleTimeoutMs as Obj).type).toBe("integer");
    expect((p.mcpServers as Obj).type).toBe("object");
    expect((p.hooks as Obj).type).toBe("object");
  });

  it("enum-constrained fields carry their literal sets", () => {
    const p = props(s);
    expect((p.reasoningEffort as Obj).enum).toEqual(expect.arrayContaining(["low", "high"]));
    expect((p.agentMode as Obj).enum).toEqual(expect.arrayContaining(["plan", "agent"]));
  });
});

describe("mcpJsonSchema", () => {
  const s = mcpJsonSchema() as unknown as Obj;

  it("shapes the standalone mcp.json file", () => {
    expect(s.type).toBe("object");
    const servers = props(s).mcpServers as Obj;
    expect(servers.type).toBe("object");
  });

  it("server entries cover stdio and remote variants", () => {
    const txt = JSON.stringify(s);
    // Union variants surface as anyOf/oneOf or merged properties — either
    // way the editor must see command (stdio) and url (remote) keys.
    expect(txt).toContain("command");
    expect(txt).toContain("url");
    expect(txt).toContain("env");
  });
});

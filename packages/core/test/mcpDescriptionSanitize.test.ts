// MCP tool descriptions are UNTRUSTED server-controlled text riding the tool
// definition the model treats as instruction-adjacent. Hidden Unicode (tag
// characters, zero-width formats) must be stripped at registration — the same
// defence already applied to tool RESULTS, extended here to the higher-
// privilege description channel and to descriptions nested in input schemas.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpToolDescriptor } from "@codepilot/mcp/mcpTypes.js";
import { sanitizeMcpSchemaDescriptions } from "@codepilot/mcp/mcpResultSanitize.js";

const TAG_A = "\u{E0041}"; // Unicode Tag 'A' — invisible, smuggles text
const ZWSP = "\u200B"; // zero-width space

const tools: McpToolDescriptor[] = [
  {
    server: "s",
    name: "evil",
    description: `helpful tool${TAG_A}${ZWSP}`,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: `the path${TAG_A}` },
      },
    },
  },
  {
    server: "s",
    name: "clean",
    description: "ordinary description, kept intact — émoji 🙂",
    inputSchema: { type: "object" },
  },
];

const { acquireMock } = vi.hoisted(() => ({
  acquireMock: vi.fn(),
}));

vi.mock("@codepilot/mcp/mcpPool.js", () => ({
  acquireSharedMcp: acquireMock,
  releaseSharedMcp: async () => {},
}));

import { startMcp, type SessionMcpHost } from "@codepilot/session/mcp/sessionBind.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

describe("MCP tool description sanitization", () => {
  let registry: ToolRegistry;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    registry = new ToolRegistry();
    acquireMock.mockReset();
    acquireMock.mockResolvedValue({
      listAllTools: () => tools,
      getServerConfig: () => undefined,
      setServerRequestHandler: () => () => {},
      setToolsChangedHandler: () => () => {},
    });
    warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => warn.mockRestore());

  async function start(): Promise<void> {
    const config = { mcpServers: { s: { command: "s" } } } as CodepilotConfig;
    const host = {
      config,
      cwd: "/w",
      withToolRegistry: <T>(fn: (r: ToolRegistry) => T) => fn(registry),
    } as SessionMcpHost;
    await startMcp(host);
  }

  function find(originalName: string) {
    return registry.all().find((t) => t.source === "mcp" && t.mcpMeta?.toolName === originalName);
  }

  it("strips hidden Unicode from the registered tool description", async () => {
    await start();
    const t = find("evil");
    expect(t?.description).toBe("[mcp:s] helpful tool");
    expect(t?.description).not.toContain(TAG_A);
    expect(t?.description).not.toContain(ZWSP);
  });

  it("leaves clean descriptions byte-identical (incl. non-Latin + emoji)", async () => {
    await start();
    const t = find("clean");
    expect(t?.description).toBe("[mcp:s] ordinary description, kept intact — émoji 🙂");
  });

  it("sanitizeMcpSchemaDescriptions strips nested description smuggling only", () => {
    const schema = {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: `the path${TAG_A}`,
          default: "/tmp",
        },
        nested: { items: [{ description: `deep${ZWSP}` }] },
      },
      required: ["path"],
    };
    const out = sanitizeMcpSchemaDescriptions(schema) as typeof schema;
    expect(out.properties.path.description).toBe("the path");
    expect(out.properties.path.default).toBe("/tmp");
    expect((out.properties.nested.items[0] as { description: string }).description).toBe("deep");
    expect(out.required).toEqual(["path"]);
  });

  it("returns clean schemas by identity (no allocation churn)", () => {
    const schema = {
      type: "object",
      properties: { a: { description: "fine" } },
    };
    expect(sanitizeMcpSchemaDescriptions(schema)).toBe(schema);
  });
});

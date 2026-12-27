import { describe, expect, it } from "vitest";
import { z } from "zod";
import { runOneTool } from "@codepilot/agentloop/agentTools.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { prepareEditFileArguments, editFileTool } from "@codepilot/tools/editFile.js";
import { ToolRegistry, type ToolDef } from "@codepilot/kernel/types.js";

describe("tool argument preparation", () => {
  it("runs before validation and execution", async () => {
    const reg = new ToolRegistry();
    const tool: ToolDef = {
      name: "echo_value",
      description: "echo",
      inputSchema: z.object({ value: z.string() }),
      permission: "read",
      prepareArguments(raw) {
        if (typeof raw === "object" && raw !== null && "value" in raw) {
          return { value: String((raw as { value: unknown }).value) };
        }
        return raw;
      },
      async execute(input) {
        return { content: input.value };
      },
    };
    reg.register(tool);

    const result = await runOneTool(
      { type: "tool_use", id: "t1", name: "echo_value", input: { value: 42 } },
      {
        tools: reg,
        permissions: new PermissionEngine({ permissionMode: "ask" }),
      } as unknown as AgentDeps,
      async () => {},
    );

    expect(result.isError).toBe(false);
    expect(result.content).toBe("42");
  });

  it("falls back to the original validation error when preparation throws", async () => {
    const reg = new ToolRegistry();
    reg.register({
      name: "strict_value",
      description: "strict",
      inputSchema: z.object({ value: z.string() }),
      permission: "read",
      prepareArguments() {
        throw new Error("broken preparer");
      },
      async execute() {
        return { content: "executed" };
      },
    });

    const result = await runOneTool(
      {
        type: "tool_use",
        id: "t1",
        name: "strict_value",
        input: { value: 42 },
      },
      {
        tools: reg,
        permissions: new PermissionEngine({ permissionMode: "ask" }),
      } as unknown as AgentDeps,
      async () => {},
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("invalid arguments for tool strict_value");
    expect(result.content).not.toContain("broken preparer");
  });
});

describe("prepareEditFileArguments", () => {
  it("parses a stringified edits array", () => {
    const raw = {
      path: "f.txt",
      edits: JSON.stringify([{ search: "a", replace: "b" }]),
    };
    const prepared = prepareEditFileArguments(raw);
    const parsed = editFileTool.inputSchema.safeParse(prepared);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.edits).toEqual([{ search: "a", replace: "b" }]);
    }
  });

  it("wraps a single edit object in an array", () => {
    const prepared = prepareEditFileArguments({
      path: "f.txt",
      edits: { search: "a", replace: "b" },
    }) as { edits: unknown[] };
    expect(prepared.edits).toHaveLength(1);
    expect(editFileTool.inputSchema.safeParse(prepared).success).toBe(true);
  });

  it("maps legacy top-level and per-edit field names", () => {
    const topLevel = prepareEditFileArguments({
      path: "f.txt",
      old_string: "a",
      new_string: "b",
      replace_all: true,
    });
    const parsedTop = editFileTool.inputSchema.safeParse(topLevel);
    expect(parsedTop.success).toBe(true);
    if (parsedTop.success) {
      expect(parsedTop.data.search).toBe("a");
      expect(parsedTop.data.replace).toBe("b");
      expect(parsedTop.data.global_replace).toBe(true);
    }

    const nested = prepareEditFileArguments({
      path: "f.txt",
      edits: [{ oldText: "a", newText: "b", replace_all: true }],
    });
    const parsedNested = editFileTool.inputSchema.safeParse(nested);
    expect(parsedNested.success).toBe(true);
    if (parsedNested.success) {
      expect(parsedNested.data.edits?.[0]).toMatchObject({
        search: "a",
        replace: "b",
        global_replace: true,
      });
    }
  });

  it("leaves malformed edit JSON unchanged so validation fails normally", () => {
    const raw = { path: "f.txt", edits: "[not json" };
    const prepared = prepareEditFileArguments(raw);
    expect(prepared).toMatchObject(raw);
    expect(editFileTool.inputSchema.safeParse(prepared).success).toBe(false);
  });
});

describe("validation errors name the keys that were sent", () => {
  async function runInvalid(input: unknown) {
    const reg = new ToolRegistry();
    reg.register({
      name: "needs_command",
      description: "run",
      inputSchema: z.object({ command: z.string() }),
      permission: "read",
      async execute() {
        return { content: "executed" };
      },
    });
    return runOneTool(
      { type: "tool_use", id: "t1", name: "needs_command", input },
      {
        tools: reg,
        permissions: new PermissionEngine({ permissionMode: "ask" }),
      } as unknown as AgentDeps,
      async () => {},
    );
  }

  it("a mistyped key is visible next to the missing-required issue", async () => {
    const result = await runInvalid({ comand: "ls" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("invalid arguments for tool needs_command");
    expect(result.content).toContain("sent keys: comand");
  });

  it("several sent keys are joined and capped", async () => {
    const result = await runInvalid({ a: 1, b: 2, c: 3 });
    expect(result.content).toContain("sent keys: a, b, c");
  });

  it("non-object input carries no sent-keys line", async () => {
    const result = await runInvalid("just a string");
    expect(result.isError).toBe(true);
    expect(result.content).not.toContain("sent keys:");
  });
});

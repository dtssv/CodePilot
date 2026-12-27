import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUNDLED_MODEL_REASONING,
  lookupModelReasoning,
  resetModelReasoningCatalogForTests,
  setModelReasoningCatalog,
  setModelReasoningOverrides,
  wireForEntry,
} from "@codepilot/providers/modelReasoning.js";
import { SESSION_FORMAT_VERSION, parseSessionFormatHeader } from "../src/sessionRehydrate.js";
import { isCopilotTokenExpiring, pollCopilotDeviceFlow, refreshCopilotAccessToken } from "@codepilot/providers/copilotAuth.js";
import { editFileTool } from "@codepilot/tools/editFile.js";
import { evaluatePermissionPolicy } from "@codepilot/permissions/policyDecision.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";
import { isInboxOutOfSync } from "../src/sessionInbox.js";
import { narrowSubagentTools } from "@codepilot/subagent/subagentTools.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { z } from "zod";

describe("modelReasoning local overrides", () => {
  afterEach(() => {
    resetModelReasoningCatalogForTests();
  });

  it("local overrides take precedence and survive remote catalog replacement", () => {
    setModelReasoningOverrides({
      wires: { custom: { kind: "effort", field: "thinking_level" } },
      overrides: [
        {
          match: "my-local-*",
          wire: "custom",
          levels: ["low", "high"],
          default: "high",
        },
      ],
    });
    expect(lookupModelReasoning("my-local-7b")?.default).toBe("high");
    expect(wireForEntry(lookupModelReasoning("my-local-7b"))).toEqual({
      kind: "effort",
      field: "thinking_level",
    });

    // Replacing the base catalog keeps local overrides intact.
    expect(setModelReasoningCatalog(BUNDLED_MODEL_REASONING)).toBe(true);
    expect(lookupModelReasoning("my-local-7b")?.wire).toBe("custom");
  });
});

describe("session JSONL format header", () => {
  it("recognises format version headers and ignores regular events", () => {
    expect(SESSION_FORMAT_VERSION).toBe(1);
    expect(parseSessionFormatHeader({ type: "format", version: 1 })).toBe(1);
    expect(parseSessionFormatHeader({ type: "message", role: "user" })).toBeNull();
    expect(parseSessionFormatHeader(null)).toBeNull();
  });
});

describe("copilotAuth expiry and refresh", () => {
  it("parses expires_in and refresh_token from device-flow token response", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: "gho_abc",
          token_type: "bearer",
          expires_in: 3600,
          refresh_token: "ghr_xyz",
          refresh_token_expires_in: 86400,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const res = await pollCopilotDeviceFlow(
      {
        deviceCode: "dev",
        userCode: "ABCD-1234",
        verificationUri: "https://github.com/login/device",
        expiresIn: 60,
        interval: 1,
      },
      { intervalSeconds: 0.001, fetchImpl: fakeFetch },
    );
    expect(res.accessToken).toBe("gho_abc");
    expect(res.refreshToken).toBe("ghr_xyz");
    expect(res.expiresAt).toBeGreaterThan(Date.now());
    expect(isCopilotTokenExpiring(res.expiresAt)).toBe(false);
    expect(isCopilotTokenExpiring(Date.now() + 10_000, 60_000)).toBe(true);
  });

  it("exchanges refresh_token for a new access token", async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: "gho_new",
          token_type: "bearer",
          expires_in: 7200,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const refreshed = await refreshCopilotAccessToken("ghr_old", {
      fetchImpl: fakeFetch,
    });
    expect(refreshed.accessToken).toBe("gho_new");
    expect(refreshed.expiresAt).toBeGreaterThan(Date.now());
  });
});

describe("edit_file post-compaction mismatch hint", () => {
  it("appends a re-read hint when a dropped file fails to match", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codepilot-edit-hint-"));
    try {
      const file = join(dir, "a.ts");
      writeFileSync(file, "export const x = 1;\n", "utf-8");
      const res = await editFileTool.execute(
        {
          path: file,
          search: "export const x = 999;",
          replace: "export const x = 2;",
        },
        {
          cwd: dir,
          isCompactedDroppedPath: (p) => p === file,
        } as never,
      );
      expect(res.isError).toBe(true);
      expect(res.content).toContain("dropped during context compaction");
      expect(res.content).toContain("read_file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evaluatePermissionPolicy pure table-driven checks", () => {
  const cwd = "/tmp/ws";
  const bashTool = { name: "bash", permission: "execute" as const };
  const writeTool = { name: "write_file", permission: "write" as const };
  const readTool = { name: "read_file", permission: "read" as const };

  it("evaluates deny, escalation, boundary, allow, and mode defaults without an engine", () => {
    // Deny beats yolo even inside chained bash commands.
    expect(
      evaluatePermissionPolicy({
        tool: bashTool,
        input: { command: "echo hi && rm -rf /tmp/foo" },
        cwd,
        mode: "yolo",
        rules: { deny: ["bash(rm *)"] },
      }),
    ).toMatchObject({ decision: "deny" });

    // Per-command sandbox escalation asks unless explicitly granted.
    expect(
      evaluatePermissionPolicy({
        tool: bashTool,
        input: {
          command: "npm test",
          escalate_sandbox: true,
          justification: "needs net",
        },
        cwd,
        mode: "yolo",
      }),
    ).toBe("ask");
    expect(
      evaluatePermissionPolicy({
        tool: bashTool,
        input: {
          command: "npm test",
          escalate_sandbox: true,
          justification: "needs net",
        },
        cwd,
        escalationGranted: true,
      }),
    ).toMatchObject({ decision: "allow" });

    // Workspace boundary denies out-of-workspace writes.
    expect(
      evaluatePermissionPolicy({
        tool: writeTool,
        input: { path: "/etc/hosts", content: "x" },
        cwd,
        workspaceBoundary: "deny-write",
      }),
    ).toBe("ask"); // Sensitive path floor triggers before workspace boundary.

    expect(
      evaluatePermissionPolicy({
        tool: writeTool,
        input: { path: "/var/tmp/outside.txt", content: "x" },
        cwd,
        workspaceBoundary: "deny-write",
      }),
    ).toMatchObject({ decision: "deny" });

    // In-workspace read is auto-allowed.
    expect(
      evaluatePermissionPolicy({
        tool: readTool,
        input: { path: "/tmp/ws/a.ts" },
        cwd,
      }),
    ).toMatchObject({ decision: "allow" });
  });

  it("matches PermissionEngine.preflight across mode switches, memory_write, and sandbox flags", () => {
    const engine = new PermissionEngine({ permissionMode: "ask" });
    const suggestTool = {
      name: "suggest_mode",
      permission: "read" as const,
      description: "",
      inputSchema: z.object({}),
      async execute() {
        return { content: "" };
      },
    };
    const memTool = {
      name: "memory_write",
      permission: "write" as const,
      description: "",
      inputSchema: z.object({}),
      async execute() {
        return { content: "" };
      },
    };
    const planTool = {
      name: "plan",
      permission: "read" as const,
      description: "",
      inputSchema: z.object({}),
      async execute() {
        return { content: "" };
      },
    };

    // Both default to ask for suggest_mode, plan(done), and memory_write(explicit).
    expect(engine.preflight(suggestTool, {})).toBe("ask");
    expect(evaluatePermissionPolicy({ tool: suggestTool, input: {}, cwd })).toBe("ask");

    expect(engine.preflight(planTool, { action: "done" })).toBe("ask");
    expect(
      evaluatePermissionPolicy({
        tool: planTool,
        input: { action: "done" },
        cwd,
      }),
    ).toBe("ask");

    expect(engine.preflight(memTool, { scope: "project" })).toBe("ask");
    expect(
      evaluatePermissionPolicy({
        tool: memTool,
        input: { scope: "project" },
        cwd,
      }),
    ).toBe("ask");

    // memoryAgentWrite: "free" allows project scope, still asks for user scope.
    const freeEngine = new PermissionEngine({
      permissionMode: "ask",
      memory: { agentWrite: "free" },
    });
    expect(freeEngine.preflight(memTool, { scope: "project" })).toMatchObject({
      decision: "allow",
    });
    expect(
      evaluatePermissionPolicy({
        tool: memTool,
        input: { scope: "project" },
        cwd,
        memoryAgentWrite: "free",
      }),
    ).toMatchObject({ decision: "allow" });
    expect(freeEngine.preflight(memTool, { scope: "user" })).toBe("ask");
    expect(
      evaluatePermissionPolicy({
        tool: memTool,
        input: { scope: "user" },
        cwd,
        memoryAgentWrite: "free",
      }),
    ).toBe("ask");

    // OS-enforced sandbox auto-allows non-dangerous bash, still asks for dangerous bash.
    expect(
      evaluatePermissionPolicy({
        tool: bashTool,
        input: { command: "npm test" },
        cwd,
        sandboxOsEnforced: true,
      }),
    ).toMatchObject({ decision: "allow" });
    expect(
      evaluatePermissionPolicy({
        tool: bashTool,
        input: { command: "rm -rf /" },
        cwd,
        sandboxOsEnforced: true,
      }),
    ).toBe("ask");
  });
});

describe("narrowSubagentTools fail-closed behaviour", () => {
  it("returns an empty registry when every requested tool name is out-of-pool", () => {
    const pool = new ToolRegistry();
    pool.register({
      name: "read_file",
      description: "read",
      inputSchema: z.object({}),
      permission: "read",
      async execute() {
        return { content: "" };
      },
    });
    const { registry, dropped } = narrowSubagentTools(pool, ["bash", "write_file"]);
    expect(registry.all()).toHaveLength(0);
    expect(dropped).toEqual(["bash", "write_file"]);
  });
});

describe("session inbox out-of-sync detection", () => {
  it("flags divergence when lastEventLinkId differs from the current JSONL tail", () => {
    expect(isInboxOutOfSync({ version: 1, lastEventLinkId: "e1", steering: [], followUps: [] }, "e1")).toBe(false);
    expect(isInboxOutOfSync({ version: 1, lastEventLinkId: "e1", steering: [], followUps: [] }, "e2")).toBe(true);
    expect(isInboxOutOfSync({ version: 1, steering: [], followUps: [] }, "e2")).toBe(false);
  });
});

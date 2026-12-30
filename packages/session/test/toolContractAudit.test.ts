// Whole-registry contract audit: every built-in tool's contract position is a
// conscious, test-enforced decision. A tool either validates structured output
// with an outputSchema or is classified textual-by-design below; write/execute
// tools declare their interruption behavior explicitly. Registering a new
// tool without taking those decisions fails this test.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateToolOutput, type ToolDef, type ToolContext } from "@codepilot/kernel/types.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import * as barrel from "../src/tools/index.js";
import { registerBuiltinsForTest, MAX_GATE_CONFIG } from "./helpers/builtinHostHarness.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";

// Enumeration derives from production registration, never a hand-maintained
// list: the session built-ins under every-open config gates (registerSessionBuiltins
// is the authority on what a session can ever see) unioned with the sub-agent
// worker registry (the only other built-in surface — task_board/team_message
// live there alone). A tool added to either registration path enters this
// audit automatically; a hand-written list would drift silently.
const auditDir = mkdtempSync(join(tmpdir(), "cp-audit-"));
const sessionTools = registerBuiltinsForTest(MAX_GATE_CONFIG, auditDir).tools;
const subagentRegistry = buildSubagentToolRegistry("worker", {
  getManager: () => null,
  getCwd: () => auditDir,
});
const subagentTools = subagentRegistry
  .names()
  .map((n) => subagentRegistry.get(n))
  .filter((t): t is ToolDef => t !== undefined);

const byName = new Map<string, ToolDef>();
for (const t of [...sessionTools, ...subagentTools]) {
  if (!byName.has(t.name)) byName.set(t.name, t);
}
const all = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));

// Tools whose result is inherently prose for the model: file content, terminal
// output, mutation acknowledgements, transcripts, or pass-through envelopes
// (MCP/plugin results arrive as foreign text — inventing a schema for them
// would be a fiction). Everything else must carry outputSchema.
const TEXTUAL_BY_DESIGN = new Set([
  "api_request",
  "apply_patch",
  "artifact_create",
  "artifact_delete",
  "artifact_update",
  "ask_user_question",
  "bash",
  "bash_kill",
  "edit_file",
  "goal",
  "harness_bridge",
  "image_gen",
  "memory_write",
  "mcp",
  "notebook_edit",
  "plan",
  "read_artifact",
  "read_file",
  "read_image",
  "schedule",
  "session_read",
  "skill",
  "start_new_task",
  "suggest_mode",
  "task",
  "task_batch",
  "task_team",
  "team_message",
  "tool_catalog",
  "video_gen",
  "web_fetch",
  "write_file",
  "write_stdin",
]);

describe("tool contract audit", () => {
  it("enumerates the built-in registry", () => {
    expect(all.length).toBeGreaterThanOrEqual(38);
    expect(new Set(all.map((t) => t.name)).size).toBe(all.length);
  });

  it("every write/execute-permission tool declares interrupt explicitly", () => {
    const missing = all
      .filter((t) => t.permission === "write" || t.permission === "execute")
      .filter((t) => t.interrupt === undefined)
      .map((t) => `${t.name} (${t.permission})`);
    expect(missing).toEqual([]);
  });

  it("every tool either declares outputSchema or is classified textual-by-design", () => {
    const undecided = all.filter((t) => t.outputSchema === undefined && !TEXTUAL_BY_DESIGN.has(t.name)).map((t) => t.name);
    expect(undecided).toEqual([]);
  });

  it("the textual classification names only real tools", () => {
    const phantom = [...TEXTUAL_BY_DESIGN].filter((n) => !byName.has(n));
    expect(phantom).toEqual([]);
  });

  it("declared outputSchemas reject malformed structured content at the boundary", () => {
    const withSchema = all.filter((t) => t.outputSchema !== undefined);
    expect(withSchema.length).toBeGreaterThanOrEqual(11);
    for (const t of withSchema) {
      const verdict = validateToolOutput(t, {
        content: "x",
        structuredContent: 42,
      });
      expect(verdict.isError, `${t.name} outputSchema accepted garbage`).toBe(true);
    }
  });

  it("undeclared schedule predicates mean the permission-level default applies", () => {
    for (const t of all) {
      if (t.mayOverlap !== undefined) expect(typeof t.mayOverlap).toBe("function");
      if (t.hasSideEffects !== undefined) expect(typeof t.hasSideEffects).toBe("function");
    }
  });
});

describe("structured output matches the schema on real executions", () => {
  function ctxFor(dir: string): ToolContext {
    const artifacts = new Map<string, string>();
    return {
      cwd: dir,
      artifact: async (blob: string | Uint8Array) => {
        const ref = `art_${artifacts.size}`;
        artifacts.set(ref, String(blob));
        return ref;
      },
      readArtifact: async (ref: string) => artifacts.get(ref) ?? "",
      sandbox: resolveSandbox({ mode: "off" }, dir),
    } as unknown as ToolContext;
  }

  function fixtureDir(): string {
    const root = mkdtempSync(join(tmpdir(), "cp-contract-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "alpha.ts"), "const alpha = 1;\n", "utf8");
    writeFileSync(join(root, "src", "beta.ts"), "const beta = 2;\n", "utf8");
    return root;
  }

  function expectValid(tool: ToolDef, result: { structuredContent?: unknown }) {
    expect(result.structuredContent, `${tool.name} produced no structured payload`).toBeDefined();
    const check = tool.outputSchema!.safeParse(result.structuredContent);
    expect(check.success, `${tool.name} structured payload violates its outputSchema`).toBe(true);
  }

  it("glob", async () => {
    const dir = fixtureDir();
    const result = await barrel.globTool.execute({ pattern: "src/*.ts" }, ctxFor(dir));
    expectValid(barrel.globTool, result);
    const files = (result.structuredContent as { files: string[] }).files;
    expect(files.some((f) => f.endsWith("alpha.ts"))).toBe(true);
  });

  it("ls", async () => {
    const dir = fixtureDir();
    const result = await barrel.lsTool.execute({ path: "src" }, ctxFor(dir));
    expectValid(barrel.lsTool, result);
    const entries = (result.structuredContent as { entries: { name: string }[] }).entries;
    expect(entries.map((e) => e.name)).toContain("alpha.ts");
  });

  it("grep content mode", async () => {
    const dir = fixtureDir();
    const result = await barrel.grepTool.execute({ pattern: "alpha", path: "src" }, ctxFor(dir));
    expectValid(barrel.grepTool, result);
  });

  it("grep files_with_matches mode", async () => {
    const dir = fixtureDir();
    const result = await barrel.grepTool.execute({ pattern: "beta", path: "src", output_mode: "files_with_matches" }, ctxFor(dir));
    expectValid(barrel.grepTool, result);
  });

  it("grep count mode", async () => {
    const dir = fixtureDir();
    const result = await barrel.grepTool.execute({ pattern: "const", path: "src", output_mode: "count" }, ctxFor(dir));
    expectValid(barrel.grepTool, result);
  });

  it("zod accepts the grep schema as a discriminated union", () => {
    const check = barrel.grepTool.outputSchema!.safeParse({
      mode: "content",
      matches: [{ file: "a", line: 1, text: "b" }],
      truncated: false,
    });
    expect(check.success).toBe(true);
  });
});

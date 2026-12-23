// File-write accounting for code_mode: nested write/edit executions must
// surface in the result's structuredContent manifest so the compaction file
// ledger and client change lists can account for files written through the
// nested channel.

import { describe, it, expect } from "vitest";
import { codeModeTool, makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { readFilesWrittenManifest } from "@codepilot/contracts/fileWrites.js";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function makeCtx(cwd: string, extra?: Partial<ToolContext>): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox(
      { mode: "workspace-write", fallback: "allow-unsandboxed" },
      cwd,
    ),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
    ...extra,
  };
}

describe("code_mode filesWritten manifest", () => {
  it("records a successful nested write_file in structuredContent", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const ctx = makeCtx(dir, {
      callDeferredTool: async () => ({ content: "ok" }),
    });
    const r = await codeModeTool.execute(
      { code: 'await writeFile("a.txt", "hello");' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const manifest = readFilesWrittenManifest(r.structuredContent);
    expect(manifest).toEqual([
      { tool: "write_file", input: { path: "a.txt", content: "hello" } },
    ]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("records several writes in execution order across helpers", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const ctx = makeCtx(dir, {
      callDeferredTool: async () => ({ content: "ok" }),
    });
    const r = await codeModeTool.execute(
      {
        code: [
          'await writeFile("a.txt", "1");',
          'await editFile("a.txt", "1", "2");',
          'await writeFile("b.txt", "3");',
        ].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const manifest = readFilesWrittenManifest(r.structuredContent);
    expect(manifest.map((e) => e.tool)).toEqual([
      "write_file",
      "edit_file",
      "write_file",
    ]);
    expect(manifest.map((e) => (e.input as { path: string }).path)).toEqual([
      "a.txt",
      "a.txt",
      "b.txt",
    ]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("does not record failed nested writes", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const ctx = makeCtx(dir, {
      callDeferredTool: async (name, args) =>
        name === "write_file" && (args as { path?: string }).path === "a.txt"
          ? { content: "permission denied", isError: true }
          : { content: "ok" },
    });
    const r = await codeModeTool.execute(
      {
        code: [
          'try { await writeFile("a.txt", "x"); } catch {}',
          'await writeFile("b.txt", "y");',
        ].join("\n"),
      },
      ctx,
    );
    // the script itself succeeds — failures are caught inside
    expect(r.isError).toBeFalsy();
    const manifest = readFilesWrittenManifest(r.structuredContent);
    expect(manifest).toEqual([
      { tool: "write_file", input: { path: "b.txt", content: "y" } },
    ]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("does not record non-mutation nested tools", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const ctx = makeCtx(dir, {
      callDeferredTool: async () => ({ content: "ok" }),
    });
    const r = await codeModeTool.execute(
      {
        code: [
          'await bash("echo hi");',
          'await readFile("a.txt");',
          'await writeFile("b.txt", "y");',
        ].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const manifest = readFilesWrittenManifest(r.structuredContent);
    expect(manifest.map((e) => e.tool)).toEqual(["write_file"]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("records mutation tools invoked through tools.call", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const reg = new ToolRegistry();
    // minimal stand-in leaf carrying the write_file name; execution is
    // intercepted by the deferred runner before the leaf body matters.
    reg.register({
      name: "write_file",
      description: "write",
      inputSchema: (await import("zod")).z.object({ path: (await import("zod")).z.string() }).passthrough(),
      permission: "write",
      exposure: "deferred",
      async execute() {
        return { content: "leaf" };
      },
    } as never);
    const cm = makeCodeModeTool(() => reg);
    const ctx = makeCtx(dir, {
      callDeferredTool: async () => ({ content: "ok" }),
    });
    const r = await cm.execute(
      { code: 'await tools.call("write_file", { path: "c.txt", content: "z" });' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const manifest = readFilesWrittenManifest(r.structuredContent);
    expect(manifest).toEqual([
      { tool: "write_file", input: { path: "c.txt", content: "z" } },
    ]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("structuredContent with a manifest passes the tool outputSchema", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const ctx = makeCtx(dir, {
      callDeferredTool: async () => ({ content: "ok" }),
    });
    const r = await codeModeTool.execute(
      { code: 'await writeFile("a.txt", "x");' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const check = codeModeTool.outputSchema?.safeParse(r.structuredContent);
    expect(check?.success).toBe(true);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  it("omits the manifest when no writes happened", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cmfw-"));
    const ctx = makeCtx(dir, {
      callDeferredTool: async () => ({ content: "ok" }),
    });
    const r = await codeModeTool.execute(
      { code: 'await bash("echo hi"); return 1;' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    const sc = r.structuredContent as Record<string, unknown>;
    expect(sc.filesWritten).toBeUndefined();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });
});

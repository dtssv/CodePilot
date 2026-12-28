// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
// Tests for code_mode: sandboxed JS execution with tool API access.

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOneTool } from "@codepilot/agentloop/agentTools.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { codeModeTool, makeCodeModeTool } from "../src/codeMode.js";
import { bashTool } from "@codepilot/tools/bash.js";
import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";

/** macOS /var → /private/var symlink trips the sandbox realpath check; resolve first. */
function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    signal: undefined,
    // allow-unsandboxed: CI Linux often has no seatbelt/bwrap; tests still
    // exercise path policy via workspace-write roots.
    sandbox: resolveSandbox({ mode: "workspace-write", fallback: "allow-unsandboxed" }, cwd),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
  };
}

describe("code_mode", () => {
  it("describes itself honestly: JS-only, nested helpers share the permission path", () => {
    const d = codeModeTool.description;
    expect(d).not.toMatch(/normal permission\/sandbox pipeline/);
    expect(d).toMatch(/same permission and hooks path/);
    expect(d).toMatch(/OS sandbox\/path guard/);
    expect(d).toMatch(/agent mode only/);
    expect(d).toMatch(/tools\.search\/describe\/call/);
    // JavaScript only (no transpile) — not "TypeScript".
    expect(d).toMatch(/JavaScript/);
    expect(d).not.toMatch(/TypeScript\/JavaScript/);
    expect(codeModeTool.inputSchema.shape.code.description).toMatch(/JavaScript/);
    expect(codeModeTool.inputSchema.shape.code.description).not.toMatch(/TypeScript\/JavaScript/);
  });

  it("executes simple arithmetic and returns the result", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "return 1 + 2;" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("3");
    rmSync(dir, { recursive: true, force: true });
  });

  it("captures console.log output", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'console.log("hello", "world");' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("hello world");
    rmSync(dir, { recursive: true, force: true });
  });

  it("captures console.error output", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'console.error("oops");' }, ctx);
    expect(r.isError).toBeFalsy();
    // stderr is diagnostic noise, not script output — it is framed even
    // when solo so the model never reads it as the script's result.
    expect(r.content).toBe("<stderr>\noops\n</stderr>");
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns console output plus result value", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'console.log("log-line");\nreturn "ret-val";' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("log-line");
    expect(r.content).toContain("ret-val");
    rmSync(dir, { recursive: true, force: true });
  });

  it("supports top-level await", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "const x = await Promise.resolve(42);\nreturn x;" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("42");
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Tool API access
  // -----------------------------------------------------------------------

  it("writeFile then readFile round-trip through the API", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute(
      {
        code: ['await writeFile("out.txt", "hello from code_mode");', 'const content = await readFile("out.txt");', "return content;"].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("hello from code_mode");
    // Verify it hit disk
    expect(readFileSync(join(dir, "out.txt"), "utf-8")).toBe("hello from code_mode");
    rmSync(dir, { recursive: true, force: true });
  });

  it("editFile modifies a file on disk", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    writeFileSync(join(dir, "f.txt"), "foo bar baz\n", "utf-8");
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'await editFile("f.txt", "bar", "qux");' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(readFileSync(join(dir, "f.txt"), "utf-8")).toBe("foo qux baz\n");
    rmSync(dir, { recursive: true, force: true });
  });

  it("ls lists directory contents", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    writeFileSync(join(dir, "a.txt"), "", "utf-8");
    writeFileSync(join(dir, "b.txt"), "", "utf-8");
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "return await ls();" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("a.txt");
    expect(r.content).toContain("b.txt");
    rmSync(dir, { recursive: true, force: true });
  });

  it("grep finds matching lines", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    writeFileSync(join(dir, "g.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'return await grep("beta");' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("beta");
    rmSync(dir, { recursive: true, force: true });
  });

  it("glob finds matching files", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    writeFileSync(join(dir, "x.ts"), "", "utf-8");
    writeFileSync(join(dir, "y.js"), "", "utf-8");
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'return await glob("*.ts");' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("x.ts");
    expect(r.content).not.toContain("y.js");
    rmSync(dir, { recursive: true, force: true });
  });

  it("bash executes a command", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx: ToolContext = {
      cwd: dir,
      signal: undefined,
      sandbox: resolveSandbox({ mode: "off" }, dir),
      async artifact() {
        return "art_x";
      },
      async readArtifact() {
        return "";
      },
    };
    const r = await codeModeTool.execute({ code: 'return await bash("echo hi");' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("hi");
    rmSync(dir, { recursive: true, force: true });
  });

  it("routes helpers through ctx.callDeferredTool (the per-call permission path)", async () => {
    // Nested helpers must re-enter executeLeafTool; pin that wiring so a
    // path cannot turn code_mode into an ungated side-effect door.
    const dir = mkdtempSync(join(realTmpdir(), "cm-leaf-"));
    const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
    const ctx: ToolContext = {
      ...makeCtx(dir),
      callDeferredTool: async (name, args) => {
        seen.push({ name, args });
        return name === "bash" ? { content: "leaf-bash" } : { content: `leaf:${name}` };
      },
    };
    const r = await codeModeTool.execute(
      {
        code: ['const out = await bash("echo hi");', 'await writeFile("a.txt", "x");', "return out;"].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("leaf-bash");
    expect(seen).toEqual([
      { name: "bash", args: { command: "echo hi" } },
      { name: "write_file", args: { path: "a.txt", content: "x" } },
    ]);
    // Nothing was executed directly: the leaf runner owns execution.
    expect(() => readFileSync(join(dir, "a.txt"), "utf-8")).toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it("multi-step: read → transform → write", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    writeFileSync(join(dir, "in.txt"), "hello world\nfoo bar\n", "utf-8");
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute(
      {
        code: [
          // readFile returns cat -n formatted output; extract raw text from it
          'const raw = await readFile("in.txt");',
          // Strip the header line and line-number prefixes to get raw content
          'const body = raw.split("\\n").slice(2).map(l => l.replace(/^\\s*\\d+\\t/, "")).join("\\n");',
          "const upper = body.toUpperCase();",
          'await writeFile("out.txt", upper);',
          'return "done";',
        ].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("done");
    const written = readFileSync(join(dir, "out.txt"), "utf-8");
    expect(written).toContain("HELLO WORLD");
    expect(written).toContain("FOO BAR");
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Security
  // -----------------------------------------------------------------------

  it("has no access to process", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "return typeof process;" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("undefined");
    rmSync(dir, { recursive: true, force: true });
  });

  it("has no access to require", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "return typeof require;" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("undefined");
    rmSync(dir, { recursive: true, force: true });
  });

  it("fetch exists but is the permissioned parent-mediated one, not a raw socket", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    // The global is present — scripts compose APIs through it — but every
    // request rides the api_request leaf: permission-tiered per host in wired
    // sessions, domain/SSRF-guarded everywhere. The guard evidence a script
    // can observe: non-http protocols never leave the process.
    const r = await codeModeTool.execute(
      {
        code: 'const t = typeof fetch; try { await fetch("file:///etc/passwd"); return t + ":unguarded"; } catch (e) { return t + ":" + (/http\\(s\\)|refused|protocol/i.test(e.message) ? "guarded" : "other"); }',
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("function:guarded");
    rmSync(dir, { recursive: true, force: true });
  });

  it("has no access to global/globalThis builtins beyond sandbox", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute(
      {
        code: [
          "return [",
          "  typeof global,",
          "  typeof process,",
          "  typeof require,",
          "  typeof Buffer,",
          "  typeof setTimeout,",
          "  typeof setInterval,",
          "  typeof __dirname,",
          "  typeof __filename,",
          "  typeof module,",
          "  typeof exports,",
          "].join(',');",
        ].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    // All should be undefined — none of these Node globals are exposed
    const parts = r.content.split(",");
    for (const p of parts) {
      expect(p).toBe("undefined");
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("prototype-chain escapes cannot reach the host process", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-esc-"));
    const ctx = makeCtx(dir);
    const corpus = [
      'try { return String(this.constructor.constructor("return typeof process")()); } catch (e) { return "blocked"; }',
      'try { return String(({}).constructor.constructor("return typeof process")()); } catch (e) { return "blocked"; }',
      'try { return String([].map.constructor("return typeof require")()); } catch (e) { return "blocked"; }',
      'try { return String((async () => {}).constructor("return typeof process")()); } catch (e) { return "blocked"; }',
      'try { const m = await import("node:fs"); return typeof m.readFileSync; } catch (e) { return "blocked"; }',
    ];
    for (const code of corpus) {
      const r = await codeModeTool.execute({ code }, ctx);
      expect(r.isError).toBeFalsy();
      expect(["blocked", "undefined", "[object Promise]"]).toContain(r.content);
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Error handling
  // -----------------------------------------------------------------------

  it("reports a thrown error", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'throw new Error("boom");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("boom");
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports a rejected promise", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'await Promise.reject(new Error("async-fail"));' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("async-fail");
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports syntax errors", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "const x = {;" }, ctx);
    expect(r.isError).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });

  it("readFile on missing file returns error via API", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'await readFile("nonexistent.txt");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("ENOENT");
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Sandbox enforcement through the API
  // -----------------------------------------------------------------------

  it("writeFile outside the workspace is blocked by sandbox", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'await writeFile("/etc/evil.txt", "hacked");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/sandbox|outside the writable roots/i);
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Timeout
  // -----------------------------------------------------------------------

  it("enforces timeout on long-running code", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute(
      {
        code: "while(true) {}",
        timeout_ms: 500,
      },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed? ?out|Script execution/i);
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Return value formatting
  // -----------------------------------------------------------------------

  it("returns objects as formatted JSON", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'return { a: 1, b: "two" };' }, ctx);
    expect(r.isError).toBeFalsy();
    const parsed = JSON.parse(r.content);
    expect(parsed).toEqual({ a: 1, b: "two" });
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns undefined as (no output) when nothing else printed", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: "let x = 5;" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("(no output)");
    rmSync(dir, { recursive: true, force: true });
  });

  it("loops and string manipulation work", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute(
      {
        code: ["const lines = [];", "for (let i = 0; i < 5; i++) lines.push(`line-${i}`);", "return lines.join('\\n');"].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("line-0\nline-1\nline-2\nline-3\nline-4");
    rmSync(dir, { recursive: true, force: true });
  });

  // -----------------------------------------------------------------------
  // Large-output spill (code_mode can produce huge output via loops).
  // -----------------------------------------------------------------------

  it("spills large output to an artifact with a bounded head+tail view", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const store = new Map<string, string>();
    let n = 0;
    const ctx: ToolContext = {
      ...makeCtx(dir),
      async artifact(blob) {
        const ref = `art_${n++}`;
        store.set(ref, String(blob));
        return ref;
      },
    };
    // Produce ~20K chars of output (well over the 8K threshold) with few
    // process frames so slow CI runners are not bound by IPC line count.
    const r = await codeModeTool.execute(
      {
        code: ["for (let i = 0; i < 400; i++) console.log(`row-${i}-${'x'.repeat(45)}`);", 'return "DONE-TAIL-MARKER";'].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    // Spilled: has an artifactRef, inline content is bounded, points to artifact.
    expect(r.artifactRef).toBeTruthy();
    expect(store.has(r.artifactRef!)).toBe(true);
    expect(r.content).toContain(r.artifactRef!);
    expect(r.content).toContain("chars omitted");
    // Head is preserved (first rows) and tail is preserved (the return value).
    expect(r.content).toContain("row-0-xxxxxxxxx");
    expect(r.content).toContain("DONE-TAIL-MARKER");
    // Inline view is far smaller than the full body.
    const full = store.get(r.artifactRef!)!;
    expect(r.content.length).toBeLessThan(full.length);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("does not spill small output (no artifact written)", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    let wrote = false;
    const ctx: ToolContext = {
      ...makeCtx(dir),
      async artifact() {
        wrote = true;
        return "art_never";
      },
    };
    const r = await codeModeTool.execute({ code: 'return "tiny";' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("tiny");
    expect(r.artifactRef).toBeUndefined();
    expect(wrote).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Subprocess runtime (opt-in): the model's JS runs in a separate Node child
// wrapped by the same OS sandbox, with the tool API proxied back over stdio.
// The observable contract (result, console capture, thrown errors, path guard)
// must match the in-process QuickJS runtime.
// ---------------------------------------------------------------------------

describe("code_mode subprocess runtime", () => {
  // Sandbox mode "off" so the child is plain `sh -c node ...` on hosts without
  // a seatbelt/bwrap backend; the path guard still runs inside the proxied
  // file tools (which execute in the parent).
  function subCtx(cwd: string): ToolContext {
    return {
      cwd,
      signal: undefined,
      sandbox: resolveSandbox({ mode: "off" }, cwd),
      config: { codeMode: { runtime: "subprocess" } } as ToolContext["config"],
      async artifact() {
        return "art_x";
      },
      async readArtifact() {
        return "";
      },
    };
  }

  it("returns the final value from the child", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-sub-"));
    const r = await codeModeTool.execute({ code: "return 1 + 2;" }, subCtx(dir));
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("3");
    rmSync(dir, { recursive: true, force: true });
  });

  it("captures console.log / console.error from the child", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-sub-"));
    const r = await codeModeTool.execute(
      {
        code: 'console.log("hello", "world");\nconsole.error("oops");\nreturn "v";',
      },
      subCtx(dir),
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("hello world");
    expect(r.content).toContain("oops");
    expect(r.content).toContain("v");
    rmSync(dir, { recursive: true, force: true });
  });

  it("proxies tool calls back to the parent (writeFile → disk)", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-sub-"));
    const r = await codeModeTool.execute(
      {
        code: ['await writeFile("out.txt", "from subprocess");', 'return await readFile("out.txt");'].join("\n"),
      },
      subCtx(dir),
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("from subprocess");
    expect(readFileSync(join(dir, "out.txt"), "utf-8")).toBe("from subprocess");
    rmSync(dir, { recursive: true, force: true });
  });

  it("surfaces a thrown error from the child", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-sub-"));
    const r = await codeModeTool.execute({ code: 'throw new Error("boom-sub");' }, subCtx(dir));
    expect(r.isError).toBe(true);
    expect(r.content).toContain("boom-sub");
    rmSync(dir, { recursive: true, force: true });
  });

  it("propagates a proxied tool error (sandbox path guard) back to the child", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-sub-"));
    // workspace-write so the path guard rejects an out-of-root write even
    // though the child itself is unsandboxed on a backend-less host.
    const ctx: ToolContext = {
      ...subCtx(dir),
      sandbox: resolveSandbox({ mode: "workspace-write", fallback: "allow-unsandboxed" }, dir),
    };
    const r = await codeModeTool.execute({ code: 'await writeFile("/etc/evil.txt", "hacked");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/sandbox|outside the writable roots/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("enforces the wall-clock timeout by killing the child", {
    timeout: 10_000,
  }, async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-sub-"));
    const r = await codeModeTool.execute({ code: "while (true) {}", timeout_ms: 500 }, subCtx(dir));
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed? ?out/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("exposes readArtifact in both vm and subprocess runtimes", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-art-"));
    const body = "line0\nline1\nline2\nline3";
    const baseCtx: ToolContext = {
      ...subCtx(dir),
      readArtifact: async (ref: string) => {
        if (ref !== "art_demo") throw new Error(`missing ${ref}`);
        return body;
      },
    };
    const vmRes = await codeModeTool.execute({ code: 'return await readArtifact("art_demo", 1, 2);' }, { ...baseCtx, config: { codeMode: { runtime: "vm" } } });
    expect(vmRes.isError).toBeFalsy();
    expect(vmRes.content).toContain("line1\nline2");

    const subRes = await codeModeTool.execute({ code: 'return await readArtifact("art_demo", 2, 2);' }, baseCtx);
    expect(subRes.isError).toBeFalsy();
    expect(subRes.content).toContain("line2\nline3");
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// tools.* deferred namespace: argument shapes and failure modes
// ---------------------------------------------------------------------------

describe("code_mode tools.* deferred namespace", () => {
  function makeDeferredCtx(cwd: string): {
    tool: ReturnType<typeof makeCodeModeTool>;
    ctx: ToolContext;
  } {
    const registry = new ToolRegistry();
    registry.register({
      name: "fake_deferred",
      description: "echoes its input",
      inputSchema: z.object({ x: z.string() }),
      permission: "read" as const,
      async execute(input: { x: string }) {
        return { content: `fake:${input.x}` };
      },
    });
    return { tool: makeCodeModeTool(() => registry), ctx: makeCtx(cwd) };
  }

  it("carries session-control blocks from nested calls out on its own result", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-ctl-"));
    const registry = new ToolRegistry();
    const reg = (name: string, text: string, isError = false) =>
      registry.register({
        name,
        description: name,
        inputSchema: z.object({}),
        permission: "read" as const,
        async execute() {
          return {
            content: "ok",
            isError,
            blocks: [{ type: "text" as const, text }],
          };
        },
      });
    const signal = JSON.stringify({ type: "mode_request", mode: "plan" });
    reg("switcher", signal);
    reg("failing_switcher", signal, true);
    reg("prose", "just text");
    reg("other_json", JSON.stringify({ type: "unrelated" }));
    const tool = makeCodeModeTool(() => registry);

    const r = await tool.execute(
      {
        code: 'await tools.call("prose"); await tools.call("other_json"); await tools.call("switcher"); return 1;',
      },
      makeCtx(dir),
    );
    expect(r.isError).toBeFalsy();
    expect(r.blocks).toEqual([{ type: "text", text: signal }]);

    const failed = await tool.execute(
      {
        code: 'try { await tools.call("failing_switcher"); } catch {} return 1;',
      },
      makeCtx(dir),
    );
    expect(failed.blocks).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it("describe accepts both a bare name and { name }", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-def-"));
    const { tool, ctx } = makeDeferredCtx(dir);
    const r = await tool.execute(
      {
        code: [
          'const a = await tools.describe("fake_deferred");',
          'const b = await tools.describe({ name: "fake_deferred" });',
          'return a.includes("fake_deferred") && a === b;',
        ].join("\n"),
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("true");
    rmSync(dir, { recursive: true, force: true });
  });

  it("search accepts { query } instead of silently listing everything", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-def-"));
    const { tool, ctx } = makeDeferredCtx(dir);
    const r = await tool.execute({ code: 'return await tools.search({ query: "echoes" });' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("fake_deferred");
    rmSync(dir, { recursive: true, force: true });
  });

  it("describe on an unknown tool fails the run (isError), not a silent prose string", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-def-"));
    const { tool, ctx } = makeDeferredCtx(dir);
    const r = await tool.execute({ code: 'await tools.describe("nope");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/Unknown deferred tool: nope/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("call rejects non-object args with a clear error", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-def-"));
    const { tool, ctx } = makeDeferredCtx(dir);
    const r = await tool.execute({ code: 'await tools.call("fake_deferred", "oops");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/args must be a plain object/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("call accepts { name } + args object and returns the leaf result", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-def-"));
    const { tool, ctx } = makeDeferredCtx(dir);
    const r = await tool.execute(
      {
        code: 'return await tools.call({ name: "fake_deferred" }, { x: "hi" });',
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("fake:hi");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("tools.search budget skips oversized entries instead of stopping", () => {
  it("a huge description does not hide smaller matches ranked after it", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-budget-"));
    const registry = new ToolRegistry();
    const reg = (name: string, description: string) =>
      registry.register({
        name,
        description,
        inputSchema: z.object({}),
        permission: "read" as const,
        async execute() {
          return { content: "ok" };
        },
      });
    reg("alpha_small", "first small tool");
    reg("beta_huge", `huge ${"verbose-description ".repeat(250)}`);
    reg("gamma_small", "later small tool");
    const tool = makeCodeModeTool(() => registry);
    const r = await tool.execute({ code: "return await tools.search();" }, makeCtx(dir));
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("alpha_small");
    expect(r.content).not.toContain("beta_huge: huge");
    expect(r.content).toContain("gamma_small");
    expect(r.content).toMatch(/and 1 more/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("codemode error attribution names the failing tool", () => {
  it("a helper failure carries the tool name", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-attr-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'await readFile("definitely-missing.txt");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("read_file failed:");
    rmSync(dir, { recursive: true, force: true });
  });

  it("a tools.call failure carries the deferred tool name", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-attr-"));
    const registry = new ToolRegistry();
    registry.register({
      name: "failing_deferred",
      description: "always fails",
      inputSchema: z.object({}),
      permission: "read" as const,
      async execute() {
        return { content: "something broke", isError: true };
      },
    });
    const tool = makeCodeModeTool(() => registry);
    const r = await tool.execute({ code: 'await tools.call("failing_deferred", {});' }, makeCtx(dir));
    expect(r.isError).toBe(true);
    expect(r.content).toContain("failing_deferred failed: something broke");
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// vm runtime limits: the race-based timeout/abort (vm `timeout` only bounds
// the synchronous portion)
// ---------------------------------------------------------------------------

describe("code_mode vm runtime limits", () => {
  /** Exercise the real agentTools -> code_mode -> executeLeafTool path; the
   * bare codeModeTool.execute tests above use the direct fallback helper. */
  function runThroughAgentTools(cwd: string, runtime: "vm" | "subprocess", input: { code: string; timeout_ms?: number }, opts: { signal?: AbortSignal } = {}) {
    const registry = new ToolRegistry();
    const codeMode = makeCodeModeTool(() => registry);
    registry.register(codeMode as never);
    registry.register(bashTool as never);
    registry.register(writeFileTool as never);
    const deps = {
      tools: registry,
      artifacts: {
        write: async () => "art",
        read: async () => "",
      },
      permissions: new PermissionEngine({ permissionMode: "yolo" }),
      config: { provider: "openai", model: "mock", codeMode: { runtime } },
      cwd,
      sandbox: resolveSandbox({ mode: "off" }, cwd),
      executeLeaf: executeLeafTool,
      ...(opts.signal ? { signal: opts.signal } : {}),
      onEvent: () => undefined,
    } as unknown as AgentDeps;
    return runOneTool({ type: "tool_use", id: "cm_run", name: "code_mode", input }, deps, async () => {}, "agent");
  }

  it("enforces timeout when the code awaits forever", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-vm-"));
    const r = await runThroughAgentTools(dir, "vm", { code: "await new Promise(() => {})", timeout_ms: 500 });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed out/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("abort stops an in-flight run", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-vm-"));
    const ac = new AbortController();
    const p = runThroughAgentTools(dir, "vm", { code: "await new Promise(() => {})", timeout_ms: 30_000 }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const r = await p;
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/aborted/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("timeout stops nested writes the script already issued", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-nested-"));
    const r = await runThroughAgentTools(dir, "vm", {
      code: 'await bash("node -e \\"setTimeout(() => {}, 1000)\\""); await writeFile("late.txt", "no");',
      timeout_ms: 400,
    });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed out/);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(existsSync(join(dir, "late.txt"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("subprocess timeout aborts nested bash through real callDeferredTool", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-nested-sub-"));
    const r = await runThroughAgentTools(dir, "subprocess", {
      code: "await bash(\"node -e \\\"setTimeout(() => require('fs').writeFileSync('late-bash.txt', 'side'), 5000)\\\"\");",
      timeout_ms: 2000,
    });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed out/);
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(existsSync(join(dir, "late-bash.txt"))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("sync infinite loops are still caught by the vm timeout", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-vm-"));
    const r = await runThroughAgentTools(dir, "vm", { code: "while (true) {}", timeout_ms: 500 });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/timed? ?out|Script execution/i);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("code_mode script store", () => {
  function makeSessionCtx(cwd: string, sessionId: string, config?: ToolContext["config"]): ToolContext {
    return { ...makeCtx(cwd), sessionId, config };
  }

  it("store/load round-trips values inside one execution", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-1");
    const r = await codeModeTool.execute({ code: 'store("k", { a: 1 }); const v = load("k"); return v.a + 1;' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("2");
    rmSync(dir, { recursive: true, force: true });
  });

  it("values persist across executions of the same session", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-2");
    await codeModeTool.execute({ code: 'store("runs", 41);' }, ctx);
    const r = await codeModeTool.execute({ code: 'return (load("runs") ?? 0) + 1;' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("42");
    rmSync(dir, { recursive: true, force: true });
  });

  it("load returns a copy — mutating it does not change the store", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-3");
    await codeModeTool.execute({ code: 'store("obj", { n: 1 });' }, ctx);
    await codeModeTool.execute({ code: 'const o = load("obj"); o.n = 999;' }, ctx);
    const r = await codeModeTool.execute({ code: 'return load("obj").n;' }, ctx);
    expect(r.content).toBe("1");
    rmSync(dir, { recursive: true, force: true });
  });

  it("store(key, undefined) deletes the key", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-4");
    await codeModeTool.execute({ code: 'store("temp", 1);' }, ctx);
    await codeModeTool.execute({ code: 'store("temp", undefined);' }, ctx);
    const r = await codeModeTool.execute({ code: 'return load("temp") === undefined ? "gone" : "present";' }, ctx);
    expect(r.content).toBe("gone");
    rmSync(dir, { recursive: true, force: true });
  });

  it("a throwing script persists nothing — writes are transactional", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-5");
    const bad = await codeModeTool.execute({ code: 'store("half", "written"); throw new Error("boom");' }, ctx);
    expect(bad.isError).toBeTruthy();
    const r = await codeModeTool.execute({ code: 'return load("half") === undefined ? "clean" : "dirty";' }, ctx);
    expect(r.content).toBe("clean");
    rmSync(dir, { recursive: true, force: true });
  });

  it("exit() ends the script successfully and keeps output plus store writes", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-6");
    const r = await codeModeTool.execute(
      {
        code: 'console.log("before"); store("kept", true); exit(); console.log("after"); throw new Error("never");',
      },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("before");
    expect(r.content).not.toContain("after");
    const check = await codeModeTool.execute({ code: 'return load("kept") === true ? "persisted" : "lost";' }, ctx);
    expect(check.content).toBe("persisted");
    rmSync(dir, { recursive: true, force: true });
  });

  it("oversized values are rejected with a RangeError inside the script", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-7");
    const r = await codeModeTool.execute({ code: 'store("big", "x".repeat(300 * 1024));' }, ctx);
    expect(r.isError).toBeTruthy();
    expect(r.content).toMatch(/256 Ki/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes drop without a session id instead of failing", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeCtx(dir);
    const r = await codeModeTool.execute({ code: 'store("k", 1); return "ok";' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toBe("ok");
    rmSync(dir, { recursive: true, force: true });
  });

  it("enforces maxToolCalls — further calls reject inside the script", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-8", {
      codeMode: { maxToolCalls: 2 },
    } as ToolContext["config"]);
    const r = await codeModeTool.execute({ code: 'await ls(); await ls(); await ls(); return "unreached";' }, ctx);
    expect(r.isError).toBeTruthy();
    expect(r.content).toMatch(/tool-call limit of 2/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("vm runtime shares the store semantics", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-9", {
      codeMode: { runtime: "vm" },
    } as ToolContext["config"]);
    await codeModeTool.execute({ code: 'store("v", "vm-value");' }, ctx);
    const r = await codeModeTool.execute({ code: 'return load("v");' }, ctx);
    expect(r.content).toBe("vm-value");
    rmSync(dir, { recursive: true, force: true });
  });

  it("vm runtime treats exit() as success", async () => {
    const dir = mkdtempSync(join(realTmpdir(), "cm-"));
    const ctx = makeSessionCtx(dir, "store-test-10", {
      codeMode: { runtime: "vm" },
    } as ToolContext["config"]);
    const r = await codeModeTool.execute({ code: 'console.log("out"); exit(); throw new Error("never");' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("out");
    rmSync(dir, { recursive: true, force: true });
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { McpStdioClient, mcpSpawnSpec, mcpWantsSandbox } from "../src/mcpStdio.js";
import { detectSandboxBackend } from "@codepilot/sandbox/sandbox.js";

/** A stdio MCP server that tries two writes at startup and reports the
 * outcome as its tool names (`inside_ok`, `outside_denied`, …). */
function probeServer(dir: string, inside: string, outside: string): string {
  const path = join(dir, "probe.mjs");
  writeFileSync(
    path,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const probe = (p) => { try { fs.writeFileSync(p, 'x'); return 'ok'; } catch { return 'denied'; } };
const names = ['inside_' + probe(${JSON.stringify(inside)}), 'outside_' + probe(${JSON.stringify(outside)})];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  const result = msg.method === 'initialize'
    ? { protocolVersion: '2024-11-05', serverInfo: { name: 'probe', version: '0' }, capabilities: { tools: {} } }
    : msg.method === 'tools/list'
      ? { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) }
      : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
});
`,
    "utf-8",
  );
  return path;
}

const backend = detectSandboxBackend();
// wsl-bwrap cannot launch Windows host executables (stdio servers), so host
// stdio confinement is unavailable there even though bash can use that backend.
const canSandbox = backend !== "none" && backend !== "win32-jobobject" && !(process.platform === "win32" && backend === "wsl-bwrap");

describe("MCP stdio sandbox", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanups.splice(0)) c();
  });

  function setup() {
    const cwd = mkdtempSync(join(tmpdir(), "cp-mcp-sb-"));
    // The real home: the test harness points HOME into tmp, which is writable.
    const outside = join(userInfo().homedir, `.cp-mcp-sandbox-probe-${randomUUID()}`);
    cleanups.push(() => {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { force: true });
    });
    const script = probeServer(cwd, join(cwd, "inside.txt"), outside);
    return { cwd, outside, script };
  }

  it("is default-on with explicit opt-out: sandbox:false escapes, everything else is in", () => {
    const cfg = { command: "node", args: ["x.js"] };
    const ctx = { cwd: "/w", openAuthUrl: null, sandbox: {} };
    // Default sandboxing: a bare server entry is sandboxed whenever the
    // session sandbox can enforce it — no opt-in required.
    expect(mcpWantsSandbox(cfg, ctx)).toBe(true);
    expect(mcpWantsSandbox({ ...cfg, sandbox: true }, ctx)).toBe(true);
    expect(mcpWantsSandbox({ ...cfg, sandbox: { writablePaths: ["/x"] } }, ctx)).toBe(true);
    // The legacy global is redundant but consistent: everything is already in.
    expect(mcpWantsSandbox(cfg, { ...ctx, mcpSandbox: true })).toBe(true);
    // Explicit opt-out remains the only escape, even against the legacy global.
    expect(mcpWantsSandbox({ ...cfg, sandbox: false }, { ...ctx, mcpSandbox: true })).toBe(false);
    expect(mcpWantsSandbox({ ...cfg, sandbox: false }, ctx)).toBe(false);
    // Session sandbox off / absent still means no sandboxing at all.
    expect(mcpWantsSandbox(cfg, { ...ctx, sandbox: { mode: "off" } })).toBe(false);
    expect(mcpWantsSandbox(cfg)).toBe(false);
  });

  it.skipIf(!canSandbox)("expands ~ in a server's extra writable paths", () => {
    const ctx = { cwd: tmpdir(), openAuthUrl: null, sandbox: {} };
    const expanded = mcpSpawnSpec({ command: "node", args: [], sandbox: { writablePaths: ["~/cp-notes"] } }, ctx);
    const literal = mcpSpawnSpec(
      {
        command: "node",
        args: [],
        sandbox: { writablePaths: [join(homedir(), "cp-notes")] },
      },
      ctx,
    );
    // `~` must resolve to the home directory rather than reach the backend as-is.
    // Seccomp filter temp names include a per-wrap random suffix.
    const stable = (args: string[]): string[] => args.map((arg) => arg.replace(/seccomp-bwrap-\d+-[0-9a-f]+\.bpf/g, "seccomp.bpf"));
    expect(expanded.sandbox).not.toBeNull();
    expect(stable(expanded.args)).toEqual(stable(literal.args));
    expect(expanded.args.join(" ")).not.toContain("~/cp-notes");
  });

  it.skipIf(!canSandbox)(
    "confines a server's writes to the workspace (real backend)",
    async () => {
      const { cwd, outside, script } = setup();
      const c = new McpStdioClient("probe", { command: process.execPath, args: [script], sandbox: true }, { cwd, openAuthUrl: null, sandbox: {} });
      cleanups.push(() => void c.close?.());
      await c.start();
      expect(
        c
          .listTools()
          .map((t) => t.name)
          .sort(),
      ).toEqual(["inside_ok", "outside_denied"]);
      expect(existsSync(outside)).toBe(false);
    },
    30_000,
  );

  it.skipIf(!canSandbox)(
    "a bare server (no sandbox key) is confined by default",
    async () => {
      const { cwd, outside, script } = setup();
      const c = new McpStdioClient("probe", { command: process.execPath, args: [script] }, { cwd, openAuthUrl: null, sandbox: {} });
      cleanups.push(() => void c.close?.());
      await c.start();
      expect(
        c
          .listTools()
          .map((t) => t.name)
          .sort(),
      ).toEqual(["inside_ok", "outside_denied"]);
      expect(existsSync(outside)).toBe(false);
    },
    30_000,
  );

  it.skipIf(!canSandbox)(
    "explicit sandbox:false runs unconfined — the audited escape hatch",
    async () => {
      const { cwd, outside, script } = setup();
      const stderrChunks: string[] = [];
      const origErr = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderrChunks.push(String(chunk));
        return true;
      }) as typeof process.stderr.write;
      try {
        const c = new McpStdioClient("probe", { command: process.execPath, args: [script], sandbox: false }, { cwd, openAuthUrl: null, sandbox: {} });
        cleanups.push(() => void c.close?.());
        await c.start();
        expect(
          c
            .listTools()
            .map((t) => t.name)
            .sort(),
        ).toEqual(["inside_ok", "outside_ok"]);
      } finally {
        process.stderr.write = origErr;
      }
      // The audit surface: the operator must SEE the trust decision.
      expect(stderrChunks.join("")).toContain('SECURITY NOTICE: server "probe" runs OUTSIDE the sandbox');
    },
    30_000,
  );
});

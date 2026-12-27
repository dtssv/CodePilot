// Generation-swap semantics for hot server replacement: a reconnect never
// leaves the server without a live generation (no tool-surface window), calls
// in flight on the retired generation complete against the connection they
// were dispatched on, the drain deadline force-stops whatever outlives it,
// and a failed replacement leaves the previous generation entirely untouched.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpManager } from "@codepilot/mcp/mcp.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A controllable mock server. Tools:
 * - `whoami` answers with the serving process's pid — generation identity is
 *   observable end-to-end through the real wire;
 * - `gated` answers with the pid only once the `release` control file exists;
 * - `hang` never answers.
 * Control files per fixture dir:
 * - `failstart`: the process exits immediately on spawn (startup failure);
 * - `slowhandshake` (content: ms): initialize answers after that delay;
 * - `release`: gates the gated tool.
 */
function writeControllableServer(): {
  dir: string;
  path: string;
  failStart: () => void;
  healStart: () => void;
  slowHandshake: (ms: number) => void;
  clearSlow: () => void;
  releaseGate: () => void;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "mcp-gen-"));
  const path = join(dir, "server.mjs");
  const ctl = (name: string) => join(dir, name);
  const body = `
import readline from 'node:readline';
import { existsSync, readFileSync } from 'node:fs';
const dir = ${JSON.stringify(dir)};
const ctl = (n) => dir + ${JSON.stringify(process.platform === "win32" ? "\\" : "/")} + n;
if (existsSync(ctl('failstart'))) process.exit(1);
const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function answerInitialize(msg) {
  send({ jsonrpc: '2.0', id: msg.id, result: {
    protocolVersion: '2024-11-05',
    serverInfo: { name: 'mock', version: '0' },
    capabilities: {},
  } });
}
const TOOLS = [
  { name: 'whoami', description: 'pid of the serving process', inputSchema: { type: 'object', properties: {} } },
  { name: 'gated', description: 'answers once released', inputSchema: { type: 'object', properties: {} } },
  { name: 'hang', description: 'never answers', inputSchema: { type: 'object', properties: {} } },
];
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    if (existsSync(ctl('slowhandshake'))) {
      const ms = parseInt(readFileSync(ctl('slowhandshake'), 'utf8'), 10) || 0;
      setTimeout(() => answerInitialize(msg), ms);
    } else {
      answerInitialize(msg);
    }
  } else if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
  } else if (msg.method === 'resources/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } });
  } else if (msg.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { prompts: [] } });
  } else if (msg.method === 'tools/call') {
    const name = msg.params && msg.params.name;
    const text = (t) => ({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: t }] } });
    if (name === 'whoami') {
      send(text('pid-' + process.pid));
    } else if (name === 'gated') {
      const poll = setInterval(() => {
        if (existsSync(ctl('release'))) {
          clearInterval(poll);
          send(text('pid-' + process.pid));
        }
      }, 25);
    } else if (name === 'hang') {
      // never answers
    } else {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown tool' } });
    }
  } else {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
  }
});
`;
  writeFileSync(path, body, "utf-8");
  return {
    dir,
    path,
    failStart: () => writeFileSync(ctl("failstart"), "", "utf-8"),
    healStart: () => {
      if (existsSync(ctl("failstart"))) unlinkSync(ctl("failstart"));
    },
    slowHandshake: (ms: number) => writeFileSync(ctl("slowhandshake"), String(ms), "utf-8"),
    clearSlow: () => {
      if (existsSync(ctl("slowhandshake"))) unlinkSync(ctl("slowhandshake"));
    },
    releaseGate: () => writeFileSync(ctl("release"), "", "utf-8"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function configs(srv: { path: string }) {
  return { mock: { command: process.execPath, args: [srv.path] } };
}

function textOf(result: unknown): string {
  return String((result as { content?: string }).content ?? "");
}

describe("McpManager generation swap", () => {
  it("the tool surface never empties while a replacement starts — no disappearance window", async () => {
    const srv = writeControllableServer();
    const mgr = new McpManager(configs(srv));
    try {
      await mgr.startAll();
      expect(mgr.listAllTools().some((t) => t.server === "mock")).toBe(true);

      srv.slowHandshake(600);
      const samples: boolean[] = [];
      let done = false;
      const reconnecting = mgr.reconnectServer("mock").then(() => {
        done = true;
      });
      // Sample the surface continuously across the whole replacement. Under
      // delete-first replacement the server would show zero tools for the
      // entire handshake window; the generation commit must never.
      while (!done) {
        samples.push(mgr.listAllTools().some((t) => t.server === "mock"));
        await sleep(15);
      }
      await reconnecting;
      expect(samples.length).toBeGreaterThan(3);
      expect(samples.every(Boolean)).toBe(true);
      expect(mgr.listAllTools().some((t) => t.server === "mock")).toBe(true);
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  }, 30_000);

  it("in-flight calls bind to their generation: the retired connection answers them while the new one serves", async () => {
    const srv = writeControllableServer();
    const mgr = new McpManager(configs(srv));
    try {
      await mgr.startAll();
      const first = textOf(await mgr.invoke("mock", "whoami", {}));
      expect(first).toMatch(/^pid-/);

      // Park a gated call on the current generation — it stays in flight.
      const inflight = mgr.invoke("mock", "gated", {});
      // Yield so the dispatch lands on the current generation before the swap.
      await sleep(50);

      await mgr.reconnectServer("mock");
      const second = textOf(await mgr.invoke("mock", "whoami", {}));
      expect(second).toMatch(/^pid-/);
      // The replacement is a fresh process: the manager serves new calls from
      // the new generation while the gated call is still parked on the old.
      expect(second).not.toBe(first);

      srv.releaseGate();
      const parked = textOf(await inflight);
      // The in-flight call completed against the generation it was dispatched
      // on — the retired connection drained it, not the new one.
      expect(parked).toBe(first);

      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  }, 30_000);

  it("the drain deadline force-stops a retired generation: calls outliving it fail honestly", async () => {
    const srv = writeControllableServer();
    const mgr = new McpManager(configs(srv), undefined, {
      drainTimeoutMs: 400,
    });
    try {
      await mgr.startAll();
      // `hang` never answers — it is still pending when the drain deadline passes.
      const inflight = mgr.invoke("mock", "hang", {});
      const settled = inflight.then(
        () => "resolved",
        (err) => `rejected:${(err as Error).message}`,
      );
      await sleep(50);

      await mgr.reconnectServer("mock");
      const outcome = await settled;
      expect(outcome).toMatch(/^rejected:/);

      // The new generation is unaffected by the retired one's fate.
      const second = textOf(await mgr.invoke("mock", "whoami", {}));
      expect(second).toMatch(/^pid-/);
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  }, 30_000);

  it("a failed replacement leaves the previous generation serving, surface and identity untouched", async () => {
    const srv = writeControllableServer();
    const mgr = new McpManager(configs(srv));
    try {
      await mgr.startAll();
      const before = mgr.getClient("mock");
      expect(before).not.toBeNull();
      const first = textOf(await mgr.invoke("mock", "whoami", {}));

      // Every new spawn now dies instantly — the replacement can never start.
      srv.failStart();
      await mgr.reconnectServer("mock");

      // The previous generation is still the live one: same client object,
      // same surface, still answering. The failure is collected, not hidden.
      expect(mgr.getClient("mock")).toBe(before);
      expect(mgr.listAllTools().some((t) => t.server === "mock")).toBe(true);
      expect(mgr.startErrors().some((e) => e.server === "mock")).toBe(true);
      expect(textOf(await mgr.invoke("mock", "whoami", {}))).toBe(first);

      srv.healStart();
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  }, 30_000);

  it("dispatch-time failures state non-execution explicitly; unknown servers stay distinct", async () => {
    const srv = writeControllableServer();
    try {
      srv.failStart();
      const mgr = new McpManager(configs(srv));
      await mgr.startAll();
      // Configured but never started: the server exists, the generation does not.
      await expect(mgr.invoke("mock", "whoami", {})).rejects.toThrow(/MCP_SERVER_UNAVAILABLE/);
      await expect(mgr.invoke("mock", "whoami", {})).rejects.toThrow(/never sent/);
      await expect(mgr.readResource("mock", "x://y")).rejects.toThrow(/MCP_SERVER_UNAVAILABLE/);
      await expect(mgr.getPrompt("mock", "p")).rejects.toThrow(/MCP_SERVER_UNAVAILABLE/);
      // A server that was never configured is a different truth.
      await expect(mgr.invoke("ghost", "whoami", {})).rejects.toThrow(/unknown MCP server/);
      await mgr.stopAll();
      srv.healStart();
    } finally {
      srv.cleanup();
    }
  }, 30_000);

  it("a removal during an in-flight replacement is not resurrected by the late commit", async () => {
    const srv = writeControllableServer();
    const mgr = new McpManager(configs(srv));
    try {
      await mgr.startAll();
      expect(mgr.listAllTools().some((t) => t.server === "mock")).toBe(true);

      // Slow the replacement's build phase so the removal lands mid-build.
      srv.slowHandshake(700);
      const replacing = mgr.setServerConfig("mock", {
        command: process.execPath,
        args: [srv.path],
      });
      await sleep(100);
      // Withdraw the server while its replacement generation is still starting.
      await mgr.setServerConfig("mock", null);
      expect(mgr.listAllTools().some((t) => t.server === "mock")).toBe(false);

      await replacing;
      // The late commit must not resurrect the server: no client, no surface.
      await sleep(900);
      expect(mgr.getClient("mock")).toBeNull();
      expect(mgr.listAllTools().some((t) => t.server === "mock")).toBe(false);

      srv.clearSlow();
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  }, 30_000);

  it("committing a generation fires the tools-changed fan-out so sessions re-register per generation", async () => {
    const srv = writeControllableServer();
    const mgr = new McpManager(configs(srv));
    try {
      await mgr.startAll();
      const fired: string[] = [];
      const unreg = mgr.setToolsChangedHandler((server) => fired.push(server));
      await mgr.reconnectServer("mock");
      expect(fired).toContain("mock");
      unreg();
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  }, 30_000);
});

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { McpManager } from "@codepilot/mcp/mcp.js";

// ---------------------------------------------------------------------------
// Controllable mock server: speaks MCP initialize/tools-list, answers `ping`
// with an empty result UNLESS the control file exists — then it errors, which
// is what an unresponsive/broken server looks like at the probe level. The
// control file lets a test flip health mid-run without respawning anything.
// ---------------------------------------------------------------------------

function writeControllableServer(): {
  path: string;
  controlPath: string;
  breakServer: () => void;
  healServer: () => void;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "mcp-heartbeat-"));
  const path = join(dir, "server.mjs");
  const controlPath = join(dir, "broken");
  const body = `
import readline from 'node:readline';
import { existsSync } from 'node:fs';
const control = ${JSON.stringify(controlPath)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  let out;
  if (msg.method === 'initialize') {
    out = { jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'mock', version: '0' },
      capabilities: {},
    } };
  } else if (msg.method === 'ping') {
    if (existsSync(control)) {
      out = { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'broken' } };
    } else {
      out = { jsonrpc: '2.0', id: msg.id, result: {} };
    }
  } else if (msg.method === 'tools/list') {
    out = { jsonrpc: '2.0', id: msg.id, result: { tools: [] } };
  } else {
    out = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } };
  }
  process.stdout.write(JSON.stringify(out) + '\\n');
});
`;
  writeFileSync(path, body, "utf-8");
  return {
    path,
    controlPath,
    breakServer: () => writeFileSync(controlPath, "", "utf-8"),
    healServer: () => {
      if (existsSync(controlPath)) unlinkSync(controlPath);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("McpManager heartbeat", () => {
  it("keeps a healthy server untouched — same client instance, clean state", async () => {
    const srv = writeControllableServer();
    try {
      const mgr = new McpManager({
        ok: { command: process.execPath, args: [srv.path] },
      });
      await mgr.startAll();
      const before = mgr.getClient("ok");
      expect(before).not.toBeNull();
      await mgr.heartbeatTick(100_000);
      expect(mgr.getClient("ok")).toBe(before);
      const state = mgr.heartbeatState().get("ok");
      expect(state?.consecutiveFailures ?? 0).toBe(0);
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  });

  it("reconnects an unresponsive server and paces retries with exponential backoff", async () => {
    const srv = writeControllableServer();
    try {
      const mgr = new McpManager({
        flaky: { command: process.execPath, args: [srv.path] },
      });
      await mgr.startAll();
      srv.breakServer();
      const original = mgr.getClient("flaky");
      expect(original).not.toBeNull();

      // First failing probe: reconnect happens (new instance), streak = 1,
      // backoff gate ≈ now + 1s.
      const t0 = 1_000_000;
      await mgr.heartbeatTick(t0);
      const afterFirst = mgr.getClient("flaky");
      expect(afterFirst).not.toBeNull();
      expect(afterFirst).not.toBe(original);
      let state = mgr.heartbeatState().get("flaky");
      expect(state?.consecutiveFailures).toBe(1);
      expect(state?.nextAttemptAt).toBe(t0 + 1_000);

      // Tick inside the backoff window: no new reconnect — instance identity
      // is the observable proof the gate held.
      await mgr.heartbeatTick(t0 + 500);
      expect(mgr.getClient("flaky")).toBe(afterFirst);

      // Tick past the gate: reconnect again, streak grows, backoff doubles.
      await mgr.heartbeatTick(t0 + 1_001);
      const afterSecond = mgr.getClient("flaky");
      expect(afterSecond).not.toBe(afterFirst);
      state = mgr.heartbeatState().get("flaky");
      expect(state?.consecutiveFailures).toBe(2);
      expect(state?.nextAttemptAt).toBe(t0 + 1_001 + 2_000);

      // And once more past the doubled gate: streak 3, backoff 4s — the
      // exponential shape is the crash-loop protection this feature exists for.
      await mgr.heartbeatTick(t0 + 1_001 + 2_001);
      state = mgr.heartbeatState().get("flaky");
      expect(state?.consecutiveFailures).toBe(3);
      expect(state?.nextAttemptAt).toBe(t0 + 1_001 + 2_001 + 4_000);

      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  });

  it("a successful probe resets the streak and clears the backoff gate", async () => {
    const srv = writeControllableServer();
    try {
      const mgr = new McpManager({
        flaky: { command: process.execPath, args: [srv.path] },
      });
      await mgr.startAll();
      srv.breakServer();
      const t0 = 2_000_000;
      await mgr.heartbeatTick(t0);
      expect(mgr.heartbeatState().get("flaky")?.consecutiveFailures).toBe(1);

      srv.healServer();
      await mgr.heartbeatTick(t0 + 1_001);
      const state = mgr.heartbeatState().get("flaky");
      expect(state?.consecutiveFailures).toBe(0);
      expect(state?.nextAttemptAt).toBe(0);
      await mgr.stopAll();
    } finally {
      srv.cleanup();
    }
  });

  it("stopAll stops the loop and clears state; stopHeartbeat is idempotent", async () => {
    const srv = writeControllableServer();
    try {
      const mgr = new McpManager({
        ok: { command: process.execPath, args: [srv.path] },
      });
      await mgr.startAll();
      await mgr.heartbeatTick();
      expect(mgr.heartbeatState().size).toBe(1);
      await mgr.stopAll();
      expect(mgr.heartbeatState().size).toBe(0);
      mgr.stopHeartbeat();
      mgr.stopHeartbeat();
    } finally {
      srv.cleanup();
    }
  });
});

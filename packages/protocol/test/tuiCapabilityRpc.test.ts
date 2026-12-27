// Protocol RPCs backing the thin TUI client: config model list/resolve,
// startup notices, and MCP exposure resolution boot over the real server.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Peer, type RpcTransport } from "../src/rpc.js";
import { PROTOCOL_VERSION, registerServer, type ServerHandle } from "../src/server.js";

function transportPair(): { a: RpcTransport; b: RpcTransport; close: () => void } {
  type Q = { lines: string[]; waiting: Array<(l: string | null) => void>; closed: boolean };
  const make = (): Q => ({ lines: [], waiting: [], closed: false });
  const a = make();
  const b = make();
  const push = (q: Q, line: string | null) => {
    if (line === null) {
      q.closed = true;
      for (const w of q.waiting.splice(0)) w(null);
      return;
    }
    const w = q.waiting.shift();
    if (w) w(line);
    else q.lines.push(line);
  };
  const mk = (mine: Q, theirs: Q): RpcTransport => ({
    write(line) {
      push(theirs, line);
    },
    async readLine() {
      const l = mine.lines.shift();
      if (l !== undefined) return l;
      if (mine.closed) return null;
      return new Promise<string | null>((resolve) => mine.waiting.push(resolve));
    },
    close() {
      push(theirs, null);
    },
  });
  return {
    a: mk(a, b),
    b: mk(b, a),
    close: () => {
      push(a, null);
      push(b, null);
    },
  };
}

describe("TUI capability RPCs", () => {
  let dir: string | undefined;
  let handle: ServerHandle | undefined;
  let serverPeer: Peer | undefined;
  let clientPeer: Peer | undefined;
  let closePair: (() => void) | undefined;

  afterEach(async () => {
    await handle?.dispose().catch(() => {});
    closePair?.();
    await Promise.allSettled([serverPeer?.close(), clientPeer?.close()]);
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    handle = undefined;
    serverPeer = undefined;
    clientPeer = undefined;
    closePair = undefined;
  });

  async function setup() {
    dir = mkdtempSync(join(tmpdir(), "cp-proto-tui-rpc-"));
    const pair = transportPair();
    closePair = pair.close;
    const server = new Peer({ transport: pair.a, debug: false });
    serverPeer = server;
    handle = registerServer(server, { defaultCwd: dir });
    const client = new Peer({ transport: pair.b, debug: false });
    clientPeer = client;
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      cwd: dir,
      clientInfo: { name: "test", version: "0" },
    });
    return { client, dir };
  }

  it("persists a provider and lists/resolves selectable models", async () => {
    const { client, dir: cwd } = await setup();
    await client.request("config/upsertProvider", {
      id: "testprov",
      preset: {
        provider: "openai",
        displayName: "Test Provider",
        baseURL: "https://example.test/v1",
        apiKey: "sk-test",
        model: "alpha",
        models: ["alpha", "beta"],
      },
      setActive: true,
    });
    const models = await client.request<{ cwd?: string }, { models: Array<{ providerId: string; model: string }> }>("config/selectableModels", {
      cwd,
    });
    expect(models.models.some((m) => m.providerId === "testprov" && m.model === "beta")).toBe(true);
    await expect(client.request("config/resolveModelTarget", { model: "testprov/beta" })).resolves.toEqual({
      model: "beta",
      providerId: "testprov",
    });
    await expect(client.request("config/resolveModelTarget", { model: "beta" })).resolves.toEqual({
      model: "beta",
      providerId: "testprov",
    });
  });

  it("returns startup notices once and mcp exposure resolution", async () => {
    const { client } = await setup();
    const first = await client.request<Record<string, never>, { network?: string; secretStorage?: string }>("config/startupNotices", {});
    expect(typeof first).toBe("object");
    const second = await client.request<Record<string, never>, { network?: string; secretStorage?: string }>("config/startupNotices", {});
    expect(second.network).toBeUndefined();
    await expect(client.request("mcp/resolveToolExposure", { serverExposure: "codemode", toolExposure: { read: "direct" }, tool: "read" })).resolves.toEqual({
      exposure: "direct",
    });
    await expect(client.request("mcp/resolveToolExposure", { serverExposure: "hidden", tool: "other" })).resolves.toEqual({
      exposure: "hidden",
    });
    await expect(client.request("mcp/resolveToolExposure", { tool: "other" })).resolves.toEqual({ exposure: "codemode" });
  });
});

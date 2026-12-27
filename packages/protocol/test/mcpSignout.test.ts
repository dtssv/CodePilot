// mcp/signout-live: credential deletion round-trips server-side and the live
// connection reconnects so it drops its token.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { projectStatePath } from "@codepilot/core";
import { handleMcpSignoutLive } from "../src/server/handlers/mcp.js";
import { liveSessions } from "../src/server/liveSessions.js";
import type { ServerContext } from "../src/server/context.js";

describe("mcp/signout-live RPC", () => {
  const ctx = {
    initialized: true,
    sessions: new Map(),
  } as unknown as ServerContext;
  const dirs: string[] = [];

  afterEach(() => {
    liveSessions.delete("stub-live");
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  function stub(cwd: string) {
    const reconnects: string[] = [];
    const session = {
      id: "stub",
      getCwd: () => cwd,
      introspection: {
        getMcpManager: () => ({
          reconnectServer: async (name: string) => {
            reconnects.push(name);
          },
        }),
      },
    } as never;
    return { session, reconnects };
  }

  it("deletes stored credentials and reconnects the live server", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-signout-rpc-"));
    dirs.push(cwd);
    const tokenDir = projectStatePath(cwd, "mcp-tokens");
    mkdirSync(tokenDir, { recursive: true });
    writeFileSync(join(tokenDir, "srv.json"), JSON.stringify({ accessToken: "tok" }), "utf-8");
    const { session, reconnects } = stub(cwd);
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = await handleMcpSignoutLive(ctx, {
      sessionId: "stub-live",
      name: "srv",
    });
    expect(res.removed).toBe(true);
    expect(reconnects).toEqual(["srv"]);
  });

  it("reports removed: false when nothing was stored", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-signout-rpc-"));
    dirs.push(cwd);
    const { session } = stub(cwd);
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = await handleMcpSignoutLive(ctx, {
      sessionId: "stub-live",
      name: "ghost",
    });
    expect(res.removed).toBe(false);
  });

  it("rejects a missing name", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-signout-rpc-"));
    dirs.push(cwd);
    const { session } = stub(cwd);
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    await expect(handleMcpSignoutLive(ctx, { sessionId: "stub-live" })).rejects.toThrow(/name required/);
  });
});

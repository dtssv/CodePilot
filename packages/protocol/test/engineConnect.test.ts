import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { waitForLiveServeInfo, discoverOrSpawnDaemon, type Spawner } from "../src/engineConnect.js";
import { clearServeInfo, writeServeInfo, type ServeInfo } from "../src/serveInfo.js";

function scheduledWrite(delayMs: number, info: ServeInfo): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle!: () => void;
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
  });
  timer = setTimeout(() => {
    timer = undefined;
    void writeServeInfo(info).finally(settle);
  }, delayMs);
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      settle();
    },
  };
}

describe("engineConnect / serve discovery", () => {
  // Isolate serve.json / server.json in a temp directory so tests never touch ~/.codepilot.
  const dir = mkdtempSync(join(tmpdir(), "codepilot-serve-test-"));
  const prevHome = process.env.CODEPILOT_HOME;
  const pendingWrites: Array<{ promise: Promise<void>; cancel: () => void }> = [];

  beforeEach(() => {
    process.env.CODEPILOT_HOME = dir;
  });

  afterEach(async () => {
    for (const write of pendingWrites.splice(0)) {
      write.cancel();
      await write.promise;
    }
    await clearServeInfo();
  });

  afterAll(() => {
    if (prevHome === undefined) delete process.env.CODEPILOT_HOME;
    else process.env.CODEPILOT_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it("waitForLiveServeInfo returns null when nothing is advertised", async () => {
    await clearServeInfo();
    const info = await waitForLiveServeInfo(200, 50);
    expect(info).toBeNull();
  });

  it("waitForLiveServeInfo picks up a live lockfile", async () => {
    await writeServeInfo({
      url: "ws://127.0.0.1:18765/rpc",
      token: "t",
      pid: process.pid,
      host: "127.0.0.1",
      port: 18765,
      startedAt: new Date().toISOString(),
    });
    const info = await waitForLiveServeInfo(1000, 20);
    expect(info?.port).toBe(18765);
    expect(info?.token).toBe("t");
  });

  it("discoverOrSpawnDaemon attaches without spawning when live", async () => {
    await writeServeInfo({
      url: "ws://127.0.0.1:18765/rpc",
      token: "abc",
      pid: process.pid,
      host: "127.0.0.1",
      port: 18765,
      startedAt: new Date().toISOString(),
    });
    const spawn = vi.fn() as unknown as Spawner;
    const { info, owned } = await discoverOrSpawnDaemon({
      command: "node",
      args: ["-e", ""],
      spawner: spawn,
    });
    expect(owned).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(info.token).toBe("abc");
  });

  it("discoverOrSpawnDaemon spawns then waits for lockfile (custom spawner)", async () => {
    await clearServeInfo();
    class FakeChild extends EventEmitter {
      stderr = new EventEmitter();
      killed = false;
      unref() {}
      kill() {
        this.killed = true;
      }
    }
    const child = new FakeChild();
    const spawner = ((..._args: unknown[]) => {
      // Publish lockfile shortly after "spawn".
      const write = scheduledWrite(30, {
        url: "ws://127.0.0.1:18765/rpc",
        token: "spawned",
        pid: process.pid,
        host: "127.0.0.1",
        port: 18765,
        startedAt: new Date().toISOString(),
      });
      pendingWrites.push(write);
      return child;
    }) as unknown as Spawner;

    const { info, owned } = await discoverOrSpawnDaemon({
      command: "node",
      args: ["serve", "--daemon"],
      waitMs: 2000,
      spawner,
    });
    expect(owned).toBe(child);
    expect(info.token).toBe("spawned");
    await Promise.all(pendingWrites.map((write) => write.promise));
  });

  it("discoverOrSpawnDaemon orphan path returns owned null after lockfile", async () => {
    await clearServeInfo();
    // Publish as if an orphan daemon appeared (we do not wait on a real spawn
    // in CI — just assert the default path does not keep an owned child when
    // serve.json shows up promptly via a racing writer).
    const write = scheduledWrite(20, {
      url: "ws://127.0.0.1:18765/rpc",
      token: "orphan",
      pid: process.pid,
      host: "127.0.0.1",
      port: 18765,
      startedAt: new Date().toISOString(),
    });
    pendingWrites.push(write);
    const { info, owned } = await discoverOrSpawnDaemon({
      command: "true",
      args: [],
      waitMs: 2000,
      // no custom spawner → orphan default; `true` exits immediately as the
      // background job and cannot publish serve.json itself — the timeout
      // writer above stands in for a real daemon.
    });
    expect(owned).toBeNull();
    expect(info.token).toBe("orphan");
    await write.promise;
  });

  it("discoverOrSpawnDaemon reuses a held port without spawning when serve.json reappears", async () => {
    await clearServeInfo();
    // A live daemon holds the port but its serve.json is momentarily gone.
    const server: Server = await new Promise((resolve) => {
      const s = createServer();
      s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      // Its re-assert republishes serve.json shortly after discovery starts.
      const write = scheduledWrite(40, {
        url: `ws://127.0.0.1:${port}/rpc`,
        token: "republished",
        pid: process.pid,
        host: "127.0.0.1",
        port,
        startedAt: new Date().toISOString(),
      });
      pendingWrites.push(write);
      const spawn = vi.fn() as unknown as Spawner;
      const { info, owned } = await discoverOrSpawnDaemon({
        command: "node",
        args: ["serve", "--daemon", "--port", String(port)],
        waitMs: 2000,
        spawner: spawn,
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(owned).toBeNull();
      expect(info.token).toBe("republished");
      await write.promise;
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("writeServeInfo also writes server.json alias", async () => {
    mkdirSync(dir, { recursive: true });
    await writeServeInfo({
      url: "ws://127.0.0.1:9/rpc",
      token: "",
      pid: process.pid,
      host: "127.0.0.1",
      port: 9,
      startedAt: new Date().toISOString(),
    });
    const alias = join(dir, "server.json");
    const body = JSON.parse(readFileSync(alias, "utf-8")) as { port: number };
    expect(body.port).toBe(9);
  });
});

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn as realSpawn, type ChildProcess } from "node:child_process";

import {
  discoverOrSpawnDaemon,
  parseBuildInfoProbe,
  pickBestCandidateIndex,
  probeBinaryBuildTime,
  splitDaemonArgs,
  resolveBestDaemonCandidate,
  type Spawner,
} from "../src/engineConnect.js";
import { shouldReplaceDaemonByBuildTime, clearServeInfo, writeServeInfo, type ServeInfo } from "../src/serveInfo.js";
import { readProcessIdentity } from "../src/processIdentity.js";

describe("splitDaemonArgs", () => {
  it("splits a bare binary launch at the serve token", () => {
    expect(splitDaemonArgs(["serve", "--daemon", "--port", "1"])).toEqual({
      prefixArgs: [],
      serveArgs: ["serve", "--daemon", "--port", "1"],
    });
  });

  it("splits a node+script launch into script prefix and serve args", () => {
    expect(splitDaemonArgs(["/x/cli.cjs", "serve", "--daemon"])).toEqual({
      prefixArgs: ["/x/cli.cjs"],
      serveArgs: ["serve", "--daemon"],
    });
  });

  it("treats args without a serve token as all serve args", () => {
    expect(splitDaemonArgs(["--daemon"])).toEqual({
      prefixArgs: [],
      serveArgs: ["--daemon"],
    });
  });
});

describe("parseBuildInfoProbe", () => {
  it("parses a one-line payload", () => {
    expect(parseBuildInfoProbe('{"buildTime":123,"buildSha":"abc"}\n')).toBe(123);
  });
  it("parses buildTime 0 (dev build) as a successful probe", () => {
    expect(parseBuildInfoProbe('{"buildTime":0}\n')).toBe(0);
  });
  it("returns null for garbage / legacy output", () => {
    expect(parseBuildInfoProbe("usage: codepilot <cmd>\n")).toBeNull();
    expect(parseBuildInfoProbe("")).toBeNull();
    expect(parseBuildInfoProbe('{"unrelated":true}\n')).toBeNull();
  });
  it("tolerates noise around the payload line", () => {
    expect(parseBuildInfoProbe('some warning\n{"buildTime":42}\ntrailing\n')).toBe(42);
  });
});

describe("pickBestCandidateIndex", () => {
  it("picks the highest positive buildTime", () => {
    expect(pickBestCandidateIndex([100, 300, 200])).toBe(1);
  });
  it("failed probes rank below everything", () => {
    expect(pickBestCandidateIndex([null, 0])).toBe(1);
    expect(pickBestCandidateIndex([null, null])).toBe(0); // tie → earliest
  });
  it("dev build (0) beats a failed probe but loses to packaged", () => {
    expect(pickBestCandidateIndex([0, 50])).toBe(1);
    expect(pickBestCandidateIndex([50, 0])).toBe(0);
  });
  it("equal positive buildTimes keep the earlier candidate", () => {
    expect(pickBestCandidateIndex([100, 100])).toBe(0);
  });
  it("empty input yields -1", () => {
    expect(pickBestCandidateIndex([])).toBe(-1);
  });
});

describe("shouldReplaceDaemonByBuildTime", () => {
  it("a strictly newer candidate replaces a packaged daemon", () => {
    expect(shouldReplaceDaemonByBuildTime(100, 200)).toBe(true);
  });
  it("equal or older never replaces — convergence, no oscillation", () => {
    expect(shouldReplaceDaemonByBuildTime(200, 200)).toBe(false);
    expect(shouldReplaceDaemonByBuildTime(300, 200)).toBe(false);
  });
  it("a legacy daemon (undefined) yields to any build-time-aware candidate", () => {
    expect(shouldReplaceDaemonByBuildTime(undefined, 100)).toBe(true);
  });
  it("a dev daemon (0) is never auto-replaced", () => {
    expect(shouldReplaceDaemonByBuildTime(0, 999999)).toBe(false);
  });
  it("a dev or unknown candidate never replaces anything", () => {
    expect(shouldReplaceDaemonByBuildTime(undefined, 0)).toBe(false);
    expect(shouldReplaceDaemonByBuildTime(100, 0)).toBe(false);
    expect(shouldReplaceDaemonByBuildTime(undefined, -1)).toBe(false);
  });
});

describe("probeBinaryBuildTime / resolveBestDaemonCandidate (real spawns)", () => {
  const dir = mkdtempSync(join(tmpdir(), "codepilot-probe-test-"));
  const script = join(dir, "fake-cli.js");
  writeFileSync(script, 'process.stdout.write(JSON.stringify({buildTime: 7777}) + "\\n");\n');
  const devScript = join(dir, "fake-dev-cli.js");
  writeFileSync(devScript, 'process.stdout.write(JSON.stringify({buildTime: 0}) + "\\n");\n');

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("probes a build-info-aware script", async () => {
    expect(await probeBinaryBuildTime(process.execPath, [script])).toBe(7777);
  });

  it("returns null for a nonexistent binary", async () => {
    expect(await probeBinaryBuildTime(join(dir, "no-such-binary"), [])).toBeNull();
  });

  it("returns null for a script printing no payload", async () => {
    const junk = join(dir, "junk.js");
    writeFileSync(junk, 'console.log("hello");\n');
    expect(await probeBinaryBuildTime(process.execPath, [junk])).toBeNull();
  });

  it("dev protection: a dev caller (probe 0) wins over packaged candidates", async () => {
    const { index } = await resolveBestDaemonCandidate([
      { command: process.execPath, prefixArgs: [devScript], label: "dev" },
      { command: process.execPath, prefixArgs: [script], label: "packaged" },
    ]);
    expect(index).toBe(0);
  });

  it("a packaged candidate beats a probing-failed caller", async () => {
    const junk = join(dir, "junk2.js");
    writeFileSync(junk, 'console.log("nope");\n');
    const { index } = await resolveBestDaemonCandidate([
      { command: process.execPath, prefixArgs: [junk], label: "legacy" },
      { command: process.execPath, prefixArgs: [script], label: "packaged" },
    ]);
    expect(index).toBe(1);
  });

  it("uses a supplied buildTime without spawning the candidate", async () => {
    const { index, probes } = await resolveBestDaemonCandidate([
      { command: join(dir, "missing-self"), prefixArgs: [], label: "self", buildTime: 4242 },
      { command: process.execPath, prefixArgs: [script], label: "packaged" },
    ]);
    expect(probes[0]).toBe(4242);
    expect(index).toBe(1);
  });
});

describe("discoverOrSpawnDaemon voting integration", () => {
  const dir = mkdtempSync(join(tmpdir(), "codepilot-vote-test-"));
  const prevHome = process.env.CODEPILOT_HOME;
  const newerScript = join(dir, "newer-cli.js");
  writeFileSync(newerScript, 'process.stdout.write(JSON.stringify({buildTime: 9000}) + "\\n");\n');
  const olderScript = join(dir, "older-cli.js");
  writeFileSync(olderScript, 'process.stdout.write(JSON.stringify({buildTime: 1000}) + "\\n");\n');
  const victims: ChildProcess[] = [];

  beforeEach(() => {
    process.env.CODEPILOT_HOME = dir;
  });

  afterAll(async () => {
    if (prevHome === undefined) delete process.env.CODEPILOT_HOME;
    else process.env.CODEPILOT_HOME = prevHome;
    for (const v of victims) {
      try {
        v.kill();
      } catch {
        /* already gone */
      }
    }
    await clearServeInfo().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  /** A sacrificial live process standing in for the running daemon. */
  function spawnVictim(): ChildProcess {
    const v = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    victims.push(v);
    return v;
  }

  function victimInfo(victim: ChildProcess, extra: Omit<ServeInfo, "pid" | "procStart" | "executable">): ServeInfo {
    const pid = victim.pid!;
    const live = readProcessIdentity(pid);
    return {
      ...extra,
      pid,
      ...(live ? { procStart: live.started, executable: live.executable } : {}),
    };
  }

  function pidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** The replacement path signals with process.kill, not child.kill — death is
   * asynchronous, so poll for it instead of reading child state. */
  async function expectDead(pid: number): Promise<void> {
    for (let i = 0; i < 30; i++) {
      if (!pidAlive(pid)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`expected pid ${pid} to be dead`);
  }

  function fakeSpawner(): { spawner: Spawner; calls: string[][] } {
    const calls: string[][] = [];
    const spawner = ((command: string, args: string[]) => {
      calls.push([command, ...args]);
      class FakeChild extends EventEmitter {
        stderr = new EventEmitter();
        unref() {}
        kill() {}
      }
      // Publish a fresh lockfile shortly after "spawn".
      setTimeout(() => {
        void writeServeInfo({
          url: "ws://127.0.0.1:18765/rpc",
          token: "spawned",
          pid: process.pid,
          host: "127.0.0.1",
          port: 18765,
          startedAt: new Date().toISOString(),
          buildTime: 9000,
        });
      }, 30);
      return new FakeChild();
    }) as unknown as Spawner;
    return { spawner, calls };
  }

  it("replaces a daemon hosting an older build and spawns the newer candidate", async () => {
    await clearServeInfo();
    const victim = spawnVictim();
    await writeServeInfo(
      victimInfo(victim, {
        url: "ws://127.0.0.1:18765/rpc",
        token: "old",
        host: "127.0.0.1",
        port: 18765,
        startedAt: new Date().toISOString(),
        buildTime: 1000,
      }),
    );
    const { spawner, calls } = fakeSpawner();
    const { info } = await discoverOrSpawnDaemon({
      command: process.execPath,
      args: [olderScript, "serve", "--daemon"],
      waitMs: 2000,
      spawner,
      candidates: [
        {
          command: process.execPath,
          prefixArgs: [olderScript],
          label: "older",
        },
        {
          command: process.execPath,
          prefixArgs: [newerScript],
          label: "newer",
        },
      ],
    });
    expect(info.token).toBe("spawned");
    // The victim daemon must have been killed, and the spawn must use the
    // NEWER candidate's script prefix.
    await expectDead(victim.pid!);
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain(newerScript);
    expect(calls[0]).not.toContain(olderScript);
  });

  it("reuses a daemon hosting an equal-or-newer build (no kill, no spawn)", async () => {
    await clearServeInfo();
    const victim = spawnVictim();
    await writeServeInfo(
      victimInfo(victim, {
        url: "ws://127.0.0.1:18765/rpc",
        token: "fresh",
        host: "127.0.0.1",
        port: 18765,
        startedAt: new Date().toISOString(),
        buildTime: 9000,
      }),
    );
    const { spawner, calls } = fakeSpawner();
    const { info } = await discoverOrSpawnDaemon({
      command: process.execPath,
      args: [olderScript, "serve", "--daemon"],
      waitMs: 2000,
      spawner,
      candidates: [
        {
          command: process.execPath,
          prefixArgs: [olderScript],
          label: "older",
        },
        {
          command: process.execPath,
          prefixArgs: [newerScript],
          label: "newer",
        },
      ],
    });
    expect(info.token).toBe("fresh");
    expect(calls.length).toBe(0);
    expect(pidAlive(victim.pid!)).toBe(true);
  });

  it("never replaces a dev daemon (buildTime 0) even with a newer candidate", async () => {
    await clearServeInfo();
    const victim = spawnVictim();
    await writeServeInfo(
      victimInfo(victim, {
        url: "ws://127.0.0.1:18765/rpc",
        token: "devdaemon",
        host: "127.0.0.1",
        port: 18765,
        startedAt: new Date().toISOString(),
        buildTime: 0,
      }),
    );
    const { spawner, calls } = fakeSpawner();
    const { info } = await discoverOrSpawnDaemon({
      command: process.execPath,
      args: [olderScript, "serve", "--daemon"],
      waitMs: 2000,
      spawner,
      candidates: [
        {
          command: process.execPath,
          prefixArgs: [newerScript],
          label: "newer",
        },
      ],
    });
    expect(info.token).toBe("devdaemon");
    expect(calls.length).toBe(0);
    expect(pidAlive(victim.pid!)).toBe(true);
  });

  it("replaces a legacy daemon (no buildTime field) with a build-aware candidate", async () => {
    await clearServeInfo();
    const victim = spawnVictim();
    await writeServeInfo(
      victimInfo(victim, {
        url: "ws://127.0.0.1:18765/rpc",
        token: "legacy",
        host: "127.0.0.1",
        port: 18765,
        startedAt: new Date().toISOString(),
      }),
    );
    const { spawner, calls } = fakeSpawner();
    const { info } = await discoverOrSpawnDaemon({
      command: process.execPath,
      args: [newerScript, "serve", "--daemon"],
      waitMs: 2000,
      spawner,
      candidates: [
        {
          command: process.execPath,
          prefixArgs: [newerScript],
          label: "newer",
        },
      ],
    });
    expect(info.token).toBe("spawned");
    expect(calls.length).toBe(1);
    await expectDead(victim.pid!);
  });

  it("reuses a newer daemon even when it is newer than every candidate", async () => {
    await clearServeInfo();
    const victim = spawnVictim();
    await writeServeInfo(
      victimInfo(victim, {
        url: "ws://127.0.0.1:18765/rpc",
        token: "newest",
        host: "127.0.0.1",
        port: 18765,
        startedAt: new Date().toISOString(),
        buildTime: 99999,
      }),
    );
    const { spawner, calls } = fakeSpawner();
    const { info } = await discoverOrSpawnDaemon({
      command: process.execPath,
      args: [newerScript, "serve", "--daemon"],
      waitMs: 2000,
      spawner,
      candidates: [
        {
          command: process.execPath,
          prefixArgs: [newerScript],
          label: "newer",
        },
      ],
    });
    expect(info.token).toBe("newest");
    expect(calls.length).toBe(0);
  });
});

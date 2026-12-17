// Cross-process single-writer lease.
//
// The lock is an advisory `<id>.lock` file created with O_EXCL. A live owner
// blocks a second acquire (SessionLockedError carrying attach info); a dead
// owner's stale lock is reclaimed; release frees the id.

import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, writeFileSync, rmSync, readFileSync, unlinkSync } from "node:fs";
import {
  acquireSessionLock,
  isLockOwnerLive,
  LOCK_HEARTBEAT_TTL_MS,
  readSessionLock,
  liveSessionLockOwner,
  sessionLockPath,
  SessionLockedError,
} from "@codepilot/session-store/sessionLock.js";
import { SESSIONS_DIR, sessionPath } from "../src/session/session-utils.js";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { Session } from "../src/session/session.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

const silentProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock-model",
  smallModel: "mock-model",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "done", finishReason: "stop" };
  },
};

function cleanup(id: string): void {
  const p = sessionLockPath(id);
  if (existsSync(p)) rmSync(p, { force: true });
}

describe("sessionLock — single-writer lease", () => {
  const ids: string[] = [];
  afterEach(() => {
    for (const id of ids) cleanup(id);
    ids.length = 0;
  });

  function freshId(suffix: string): string {
    const id = `lock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${suffix}`;
    ids.push(id);
    return id;
  }

  it("acquires a free session and records the owner (this pid)", () => {
    const id = freshId("acquire");
    const lease = acquireSessionLock(id, { host: "cli" });
    expect(existsSync(sessionLockPath(id))).toBe(true);
    expect(lease.owner.pid).toBe(process.pid);
    expect(lease.owner.host).toBe("cli");
    const onDisk = readSessionLock(id);
    expect(onDisk?.pid).toBe(process.pid);
    lease.release();
    expect(existsSync(sessionLockPath(id))).toBe(false);
  });

  it("refuses a second acquire while a live OTHER process holds it; same-pid is reentrant", () => {
    const id = freshId("contend");
    // A foreign live owner: use this test process's parent-ish pid trick — we
    // simulate another live process by writing a lock owned by a pid we know is
    // alive but is NOT ours (process.ppid, the test runner's parent).
    const ppid = process.ppid;
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({ pid: ppid, acquiredAt: Date.now() }),
      "utf-8",
    );
    try {
      acquireSessionLock(id);
      throw new Error("expected SessionLockedError");
    } catch (err) {
      expect(err).toBeInstanceOf(SessionLockedError);
      expect((err as SessionLockedError).owner.pid).toBe(ppid);
      expect((err as SessionLockedError).sessionId).toBe(id);
    }
    rmSync(sessionLockPath(id), { force: true });

    // Same-pid re-acquire is reentrant (in-process concurrency is the live
    // registry's job): a second acquire from THIS process is granted, sharing
    // the lock, and its release does not yank it from the first holder.
    const first = acquireSessionLock(id);
    const second = acquireSessionLock(id);
    expect(second.owner.pid).toBe(process.pid);
    second.release(); // no-op — must not remove the shared lock
    expect(existsSync(sessionLockPath(id))).toBe(true);
    first.release();
    expect(existsSync(sessionLockPath(id))).toBe(false);
  });


  it("joins leniently when the lock file is owned by this pid but unknown to the registry", () => {
    const id = freshId("foreign");
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({ pid: process.pid, leaseId: "foreign-lease", acquiredAt: Date.now() }),
      "utf-8",
    );
    const lease = acquireSessionLock(id);
    expect(lease.owner.leaseId).toBe("foreign-lease");
    lease.release();
    expect(existsSync(sessionLockPath(id))).toBe(false);
  });

  it("reclaims a stale lock whose owner pid is dead", () => {
    const id = freshId("stale");
    mkdirSync(SESSIONS_DIR, { recursive: true });
    // A dead pid: 2^31-1 is never a running process.
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({ pid: 2147483646, acquiredAt: 1 }),
      "utf-8",
    );
    expect(liveSessionLockOwner(id)).toBeNull(); // dead → not live
    const lease = acquireSessionLock(id); // reclaimed
    expect(lease.owner.pid).toBe(process.pid);
    lease.release();
  });

  it("reclaims a corrupt lock file", () => {
    const id = freshId("corrupt");
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(sessionLockPath(id), "{ not json", "utf-8");
    expect(readSessionLock(id)).toBeNull();
    const lease = acquireSessionLock(id);
    expect(lease.owner.pid).toBe(process.pid);
    lease.release();
  });

  it("liveSessionLockOwner returns the live owner and null when free", () => {
    const id = freshId("live");
    expect(liveSessionLockOwner(id)).toBeNull();
    const lease = acquireSessionLock(id, { url: "ws://127.0.0.1:1/rpc", token: "t" });
    const owner = liveSessionLockOwner(id);
    expect(owner?.pid).toBe(process.pid);
    expect(owner?.url).toBe("ws://127.0.0.1:1/rpc");
    expect(owner?.token).toBe("t");
    lease.release();
    expect(liveSessionLockOwner(id)).toBeNull();
  });

  it("release is a no-op when another process reclaimed the lock", () => {
    const id = freshId("reclaimed");
    const lease = acquireSessionLock(id);
    // Simulate a reclaim by a different pid overwriting the lock file.
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({ pid: process.pid + 1, acquiredAt: Date.now() }),
      "utf-8",
    );
    lease.release(); // must NOT delete the other owner's lock
    expect(existsSync(sessionLockPath(id))).toBe(true);
    // Cleanup the foreign lock ourselves.
    rmSync(sessionLockPath(id), { force: true });
  });
});

describe("Session — write-lease integration", () => {
  let dir: string;
  const sessions: Session[] = [];
  const ids: string[] = [];

  afterEach(async () => {
    for (const s of sessions) await s.lifecycle.dispose().catch(() => undefined);
    sessions.length = 0;
    for (const id of ids) {
      for (const p of [sessionPath(id), sessionLockPath(id)]) {
        if (existsSync(p)) rmSync(p, { force: true });
      }
      for (const suffix of ["title", "cwd", "state", "history.md"]) {
        const p = `${SESSIONS_DIR}/${id}.${suffix}`;
        if (existsSync(p)) rmSync(p, { force: true });
      }
    }
    ids.length = 0;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function makeSession(id: string, opts?: { readOnly?: boolean }): Session {
    ids.push(id);
    const s = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      },
      model: "mock-model",
      provider: silentProvider,
      pluginRuntimes: false,
      ...(opts?.readOnly ? { readOnly: true } : {}),
    });
    sessions.push(s);
    return s;
  }

  it("a write-open holds the lease and refuses a cross-process writer; same-pid resume is reentrant", async () => {
    dir = `${tmpdir()}/lease-${Date.now()}-a`;
    mkdirSync(dir, { recursive: true });
    const id = `lease_${Date.now()}_a`;
    const first = makeSession(id);
    await first.lifecycle.init();
    expect(existsSync(sessionLockPath(id))).toBe(true);

    // A same-pid re-open (e.g. an in-process resume) is reentrant — it shares
    // the lease rather than being refused.
    const second = makeSession(id);
    await expect(second.lifecycle.init()).resolves.toBeUndefined();

    // Simulate a DIFFERENT live process owning the lock → a write-open is
    // refused with SessionLockedError carrying the owner's attach info.
    await first.lifecycle.dispose();
    sessions.splice(sessions.indexOf(first), 1);
    await second.lifecycle.dispose();
    sessions.splice(sessions.indexOf(second), 1);
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({ pid: process.ppid, acquiredAt: Date.now(), url: "ws://127.0.0.1:1/rpc" }),
      "utf-8",
    );
    const third = makeSession(id);
    await expect(third.lifecycle.init()).rejects.toThrow(SessionLockedError);
    sessions.splice(sessions.indexOf(third), 1);
    rmSync(sessionLockPath(id), { force: true });
  });

  it("a read-only open acquires no lease and never writes", async () => {
    dir = `${tmpdir()}/lease-${Date.now()}-b`;
    mkdirSync(dir, { recursive: true });
    const id = `lease_${Date.now()}_b`;
    // Seed a crash transcript whose tail is `running` with a dangling call.
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const seed: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "go" }] },
      { type: "status", status: "running" },
      {
        type: "message",
        id: "m1",
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "bash", input: {} }],
      },
      { type: "tool_call", id: "call_1", name: "bash", input: {} },
    ];
    writeFileSync(sessionPath(id), seed.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
    const before = seed.length;

    const ro = makeSession(id, { readOnly: true });
    await ro.lifecycle.init();
    // No lease was taken.
    expect(existsSync(sessionLockPath(id))).toBe(false);
    // Read-only did NOT seal the orphan: the file is byte-for-byte unchanged.
    const after = readFileSync(sessionPath(id), "utf-8")
      .split("\n")
      .filter((l) => l.trim());
    expect(after).toHaveLength(before);
    // A write-open CAN still acquire the lease (the read-only handle never held it).
    const writer = makeSession(id);
    await writer.lifecycle.init();
    expect(existsSync(sessionLockPath(id))).toBe(true);
  });
});

describe("in-process refcounted ownership", () => {
  it("keeps the lock file until the last same-process holder releases", async () => {
    const id = `lockref-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const a = acquireSessionLock(id);
    const b = acquireSessionLock(id);
    expect(existsSync(a.path)).toBe(true);
    a.release();
    // First holder gone, but B still relies on the lease — file must survive.
    expect(existsSync(a.path)).toBe(true);
    b.release();
    expect(existsSync(a.path)).toBe(false);
  });

  it("release is idempotent and a double-release cannot drop a later holder's lock", async () => {
    const id = `lockref-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const a = acquireSessionLock(id);
    const b = acquireSessionLock(id);
    b.release();
    b.release();
    expect(existsSync(a.path)).toBe(true);
    a.release();
    expect(existsSync(a.path)).toBe(false);
  });

  it("a stale release never deletes a lock rewritten with a new leaseId", async () => {
    const id = `lockref-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const a = acquireSessionLock(id);
    // Simulate a reclaimer rewriting the file under a different lease.
    writeFileSync(a.path, JSON.stringify({ pid: process.pid, leaseId: "other-lease", acquiredAt: Date.now() }));
    // Forcefully expire the in-process entry by releasing all holders.
    a.release();
    expect(existsSync(a.path)).toBe(true);
    unlinkSync(a.path);
  });
});

describe("sessionLock — heartbeat lease", () => {
  const ids: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    for (const id of ids) {
      const p = sessionLockPath(id);
      if (existsSync(p)) rmSync(p, { force: true });
    }
    ids.length = 0;
  });

  function freshId(suffix: string): string {
    const id = `lockhb_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${suffix}`;
    ids.push(id);
    return id;
  }

  it("is born heartbeat-aware with heartbeatAt set", () => {
    const id = freshId("birth");
    const lease = acquireSessionLock(id, { host: "cli" });
    const onDisk = readSessionLock(id);
    expect(onDisk?.heartbeatAt).toBeTypeOf("number");
    expect(onDisk!.heartbeatAt!).toBeGreaterThanOrEqual(onDisk!.acquiredAt);
    lease.release();
  });

  it("refreshes heartbeatAt on the interval and stops after release", () => {
    vi.useFakeTimers();
    const id = freshId("beat");
    const lease = acquireSessionLock(id, { host: "cli" });
    const first = readSessionLock(id)!.heartbeatAt!;
    vi.advanceTimersByTime(16_000);
    const second = readSessionLock(id)!.heartbeatAt!;
    expect(second).toBeGreaterThan(first);
    lease.release();
    // Released: the file is gone, and nothing resurrects it.
    vi.advanceTimersByTime(30_000);
    expect(existsSync(sessionLockPath(id))).toBe(false);
  });

  it("a stale heartbeat is dead even while the pid is alive (pid-reuse protection)", () => {
    const id = freshId("stale");
    mkdirSync(SESSIONS_DIR, { recursive: true });
    // Simulate the pid-reuse accident: a foreign process now runs under a pid
    // whose original owner died mid-lease. The lock file is real but nothing
    // refreshes it — the heartbeat ages out.
    writeFileSync(
      sessionLockPath(id),
      JSON.stringify({
        pid: process.pid, // alive — this is what fools pid-only liveness
        leaseId: "dead-lease",
        acquiredAt: Date.now() - LOCK_HEARTBEAT_TTL_MS - 60_000,
        heartbeatAt: Date.now() - LOCK_HEARTBEAT_TTL_MS - 1_000,
      }),
    );
    expect(isLockOwnerLive(readSessionLock(id)!)).toBe(false);
    expect(liveSessionLockOwner(id)).toBeNull();
    // Acquire reclaims the stale lock instead of wedging on the live pid.
    const lease = acquireSessionLock(id, { host: "cli" });
    expect(lease.owner.leaseId).not.toBe("dead-lease");
    lease.release();
  });

  it("a fresh heartbeat keeps the lease alive", () => {
    const live = {
      pid: process.pid,
      leaseId: "live-lease",
      acquiredAt: Date.now() - 10_000,
      heartbeatAt: Date.now(),
    };
    expect(isLockOwnerLive(live)).toBe(true);
  });

  it("legacy locks without heartbeatAt fall back to pid-only liveness", () => {
    const legacy = {
      pid: process.pid,
      leaseId: "legacy",
      acquiredAt: Date.now() - 30 * 24 * 3600_000, // ancient — would fail any TTL
    };
    expect(isLockOwnerLive(legacy)).toBe(true);
    expect(isLockOwnerLive({ ...legacy, pid: 999_999_999 })).toBe(false);
  });
});

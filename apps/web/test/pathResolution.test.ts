// pathResolution cache: dedupe of concurrent lookups, negative-entry TTL
// expiry, positive-entry persistence, and RPC-failure non-caching.

import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";

import {
  clearPathResolutionCache,
  resetPathResolutionScope,
  resolveWorkspacePathCached,
} from "../src/state/pathResolution.js";
import type { CodepilotClient } from "../src/protocol/client.js";

function fakeClient(impl: (path: string) => Promise<{ path: string; absolute: string; exists: boolean }>) {
  const calls: string[] = [];
  const client = {
    resolveWorkspace: vi.fn(async (path: string) => {
      calls.push(path);
      return impl(path);
    }),
  } as unknown as CodepilotClient;
  return { client, calls };
}

const hit = (path: string) => Promise.resolve({ path, absolute: `/ws/${path}`, exists: true });
const miss = (path: string) => Promise.resolve({ path, absolute: `/ws/${path}`, exists: false });

describe("resolveWorkspacePathCached", () => {
  beforeEach(() => {
    clearPathResolutionCache();
    vi.useRealTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("dedupes concurrent lookups of the same key into one RPC", async () => {
    const { client, calls } = fakeClient(hit);
    const [a, b] = await Promise.all([
      resolveWorkspacePathCached(client, "/ws", "src/a.ts"),
      resolveWorkspacePathCached(client, "/ws", "src/a.ts"),
    ]);
    expect(calls).toHaveLength(1);
    expect(a?.exists).toBe(true);
    expect(b?.exists).toBe(true);
  });

  it("serves repeat positive lookups from cache without further RPCs", async () => {
    const { client, calls } = fakeClient(hit);
    await resolveWorkspacePathCached(client, "/ws", "src/a.ts");
    await resolveWorkspacePathCached(client, "/ws", "src/a.ts");
    expect(calls).toHaveLength(1);
  });

  it("keys the cache per cwd — same path in two workspaces resolves twice", async () => {
    const { client, calls } = fakeClient(hit);
    await resolveWorkspacePathCached(client, "/ws1", "src/a.ts");
    await resolveWorkspacePathCached(client, "/ws2", "src/a.ts");
    expect(calls).toHaveLength(2);
  });

  it("expires negative entries after the TTL so late-created files can prove", async () => {
    vi.useFakeTimers();
    let existing = false;
    const { client, calls } = fakeClient((path) => (existing ? hit(path) : miss(path)));
    const first = await resolveWorkspacePathCached(client, "/ws", "new-file.ts");
    expect(first?.exists).toBe(false);
    // Within the TTL the negative answer is sticky — no new RPC.
    vi.advanceTimersByTime(10_000);
    await resolveWorkspacePathCached(client, "/ws", "new-file.ts");
    expect(calls).toHaveLength(1);
    // Past the TTL a re-render re-proves and sees the file now exists.
    vi.advanceTimersByTime(25_000);
    existing = true;
    const second = await resolveWorkspacePathCached(client, "/ws", "new-file.ts");
    expect(calls).toHaveLength(2);
    expect(second?.exists).toBe(true);
  });

  it("positive entries do not expire with time", async () => {
    vi.useFakeTimers();
    const { client, calls } = fakeClient(hit);
    await resolveWorkspacePathCached(client, "/ws", "src/a.ts");
    vi.advanceTimersByTime(120_000);
    const again = await resolveWorkspacePathCached(client, "/ws", "src/a.ts");
    expect(calls).toHaveLength(1);
    expect(again?.exists).toBe(true);
  });

  it("caps concurrent distinct lookups so a transcript open cannot flood the server", async () => {
    let active = 0;
    let peak = 0;
    const client = {
      resolveWorkspace: vi.fn(async (path: string) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
        return { path, absolute: `/ws/${path}`, exists: true };
      }),
    } as unknown as CodepilotClient;
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => resolveWorkspacePathCached(client, "/ws", `src/f${i}.ts`)),
    );
    expect(peak).toBeLessThanOrEqual(6);
    expect(client.resolveWorkspace).toHaveBeenCalledTimes(12);
  });

  it("drops queued lookups from a previous transcript after a session switch", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const client = {
      resolveWorkspace: vi.fn(async (path: string) => {
        started.push(path);
        await gate;
        return { path, absolute: `/ws/${path}`, exists: true };
      }),
    } as unknown as CodepilotClient;
    const pending = Array.from({ length: 8 }, (_, i) =>
      resolveWorkspacePathCached(client, "/ws", `old/${i}.ts`),
    );
    await vi.waitFor(() => expect(started.length).toBe(6));
    resetPathResolutionScope();
    release();
    await Promise.all(pending);
    expect(started.length).toBe(6);

    const restarted: string[] = [];
    const next = {
      resolveWorkspace: vi.fn(async (path: string) => {
        restarted.push(path);
        return { path, absolute: `/ws/${path}`, exists: true };
      }),
    } as unknown as CodepilotClient;
    await resolveWorkspacePathCached(next, "/ws", "old/0.ts");
    expect(restarted).toEqual(["old/0.ts"]);
  });

  it("does not cache RPC failures — a momentary error retries next time", async () => {
    let fail = true;
    const { client, calls } = fakeClient((path) => {
      if (fail) return Promise.reject(new Error("connection lost"));
      return hit(path);
    });
    const first = await resolveWorkspacePathCached(client, "/ws", "src/a.ts");
    expect(first).toBeNull();
    fail = false;
    const second = await resolveWorkspacePathCached(client, "/ws", "src/a.ts");
    expect(calls).toHaveLength(2);
    expect(second?.exists).toBe(true);
  });
});

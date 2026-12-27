import { describe, expect, it } from "vitest";
import { acquireSharedMcp, releaseSharedMcp } from "@codepilot/mcp/mcpPool.js";

// Real-manager pooling semantics. The server command does not exist, so
// startAll's per-server error swallowing resolves quickly and the tests
// exercise the pool machinery itself rather than any transport.
function cfg(name: string) {
  return {
    [name]: { command: `definitely-not-a-real-binary-${name}` },
  } as never;
}

describe("mcp pool edge cases", () => {
  it("returns null for an empty server set instead of starting a manager", async () => {
    expect(await acquireSharedMcp({})).toBeNull();
  });

  it("releasing a null manager is a no-op", async () => {
    await expect(releaseSharedMcp(null)).resolves.toBeUndefined();
  });

  it("shares one manager across identical server configs", async () => {
    const m1 = await acquireSharedMcp(cfg("poolhit"));
    const m2 = await acquireSharedMcp(cfg("poolhit"));
    expect(m1).not.toBeNull();
    expect(m2).toBe(m1);
    await releaseSharedMcp(m1);
    // One release only drops the refcount; the manager must still be pooled.
    const m3 = await acquireSharedMcp(cfg("poolhit"));
    expect(m3).toBe(m1);
    await releaseSharedMcp(m3);
    await releaseSharedMcp(m2);
    // After the final release the next acquire starts a fresh manager.
    const m4 = await acquireSharedMcp(cfg("poolhit"));
    expect(m4).not.toBeNull();
    await releaseSharedMcp(m4);
  });

  it("accepts a bare numeric request timeout", async () => {
    const m = await acquireSharedMcp(cfg("numopts"), undefined, 5000);
    expect(m).not.toBeNull();
    await releaseSharedMcp(m);
  });

  it("separates pools by timeout and startup options", async () => {
    const a = await acquireSharedMcp(cfg("optssep"), undefined, {
      requestTimeoutMs: 4000,
      startupTimeoutMs: 2000,
    });
    const b = await acquireSharedMcp(cfg("optssep"), undefined, {
      requestTimeoutMs: 9000,
    });
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(b).not.toBe(a);
    await releaseSharedMcp(a);
    await releaseSharedMcp(b);
  });

  it("releasing an unknown manager is a no-op", async () => {
    const m = await acquireSharedMcp(cfg("unknownrel"));
    await releaseSharedMcp(m);
    // Second release: manager already evicted — must not throw.
    await releaseSharedMcp(m);
  });
});

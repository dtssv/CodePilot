// The Windows sandbox network confinement permanently exempts one loopback
// span for proxy traffic — the proxy must bind inside it or the jail cannot
// reach its own egress gateway. These tests evidence the binding contract:
// in-range success, stepping past occupied candidates, and fail-closed
// exhaustion rather than a silent bind outside the enforceable span.

import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { startNetProxy, type RunningNetProxy } from "@codepilot/workspace/netProxy.js";

const POLICY = {
  allow: ["example.com"],
  allowPorts: [443],
  denyLog: false,
  allowLocal: false,
};

describe("netProxy port range binding", () => {
  const closables: Array<() => Promise<void>> = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const close of closables.splice(0)) await close().catch(() => {});
    for (const s of servers.splice(0)) await new Promise<void>((d) => s.close(() => d()));
  });

  function track(proxy: RunningNetProxy): RunningNetProxy {
    closables.push(() => proxy.close());
    return proxy;
  }

  it("binds inside the configured span", async () => {
    const proxy = track(
      await startNetProxy(POLICY, undefined, {
        portRange: { low: 48200, high: 48210 },
      }),
    );
    expect(proxy.port).toBeGreaterThanOrEqual(48200);
    expect(proxy.port).toBeLessThanOrEqual(48210);
  });

  it("steps past an occupied candidate", async () => {
    // Occupy the span's first port so the proxy must advance.
    const blocker = createServer();
    servers.push(blocker);
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(48220, "127.0.0.1", () => resolve());
    });
    const proxy = track(
      await startNetProxy(POLICY, undefined, {
        portRange: { low: 48220, high: 48225 },
      }),
    );
    expect(proxy.port).toBeGreaterThan(48220);
    expect(proxy.port).toBeLessThanOrEqual(48225);
  });

  it("fails rather than binding outside an exhausted span", async () => {
    const blocker = createServer();
    servers.push(blocker);
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(48230, "127.0.0.1", () => resolve());
    });
    await expect(
      startNetProxy(POLICY, undefined, {
        portRange: { low: 48230, high: 48230 },
      }),
    ).rejects.toThrow(/no free loopback port/);
  });

  it("still binds ephemeral without a span", async () => {
    const proxy = track(await startNetProxy(POLICY));
    expect(proxy.port).toBeGreaterThan(0);
  });
});

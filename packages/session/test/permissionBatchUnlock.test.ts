import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import type { PermissionResolution } from "@codepilot/contracts/permissions.js";
import { createSession } from "../src/session.js";

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out");
}

describe("pending permission batch unlock", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "cp-perm-batch-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("auto-resolves sibling bash prompts from the same command family and retires their wire cards", async () => {
    const session = await createSession({
      cwd: workDir,
      model: "m",
      config: { permissionMode: "ask", sandbox: { mode: "off" } },
    });
    const resolvers = new Map<string, (r: PermissionResolution) => void>();
    const events: Event[] = [];
    const unsubscribe = session.subscribe((e) => events.push(e));
    session.onPermissionRequest = (req) =>
      new Promise<PermissionResolution>((resolve) => {
        resolvers.set(req.requestId, resolve);
      });
    try {
      const first = session.onPermissionRequestWithBatch({
        requestId: "r1",
        toolName: "bash",
        input: { command: "npm test" },
        reason: "test",
        alwaysProposal: { rules: ["bash(npm test)"], exact: true },
      });
      const second = session.onPermissionRequestWithBatch({
        requestId: "r2",
        toolName: "bash",
        input: { command: "npm run build" },
        reason: "test",
      });
      await waitFor(() => resolvers.size === 2);
      resolvers.get("r1")!("always-project");
      await expect(first).resolves.toBe("always-project");
      // The agent loop records the Always grant right after the handler
      // returns; its rule-added listener unlocks the remaining waiter.
      session.permissionEngine.addSessionRule("bash(npm test)");
      await expect(second).resolves.toBe("allow");
      expect(events.some((e) => e.type === "permission_decision" && e.requestId === "r2" && e.decision === "allow")).toBe(true);
    } finally {
      unsubscribe();
      await session.lifecycle.dispose();
    }
  });

  it("does not cross-auto-approve unrelated command families", async () => {
    const session = await createSession({
      cwd: workDir,
      model: "m",
      config: { permissionMode: "ask", sandbox: { mode: "off" } },
    });
    const resolvers = new Map<string, (r: PermissionResolution) => void>();
    const unsubscribe = session.subscribe(() => {});
    session.onPermissionRequest = (req) =>
      new Promise<PermissionResolution>((resolve) => {
        resolvers.set(req.requestId, resolve);
      });
    try {
      const first = session.onPermissionRequestWithBatch({
        requestId: "r1",
        toolName: "bash",
        input: { command: "npm test" },
        reason: "test",
        alwaysProposal: { rules: ["bash(npm test)"], exact: true },
      });
      let settled = false;
      const second = session
        .onPermissionRequestWithBatch({
          requestId: "r2",
          toolName: "bash",
          input: { command: "curl https://example.com" },
          reason: "test",
        })
        .then((r) => {
          settled = true;
          return r;
        });
      await waitFor(() => resolvers.size === 2);
      resolvers.get("r1")!("always");
      await expect(first).resolves.toBe("always");
      session.permissionEngine.addSessionRule("bash(npm test)");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      resolvers.get("r2")!("deny");
      await expect(second).resolves.toBe("deny");
    } finally {
      unsubscribe();
      await session.lifecycle.dispose();
    }
  });
});

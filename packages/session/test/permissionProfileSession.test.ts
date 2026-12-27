import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/session.js";

const tempHome = process.env.HOME ?? tmpdir();

describe("session permission profile", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "permission-profile-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("derives one live explanation from the active permission mode and sandbox policy", async () => {
    const session = await createSession({
      cwd: workDir,
      config: {
        permissionMode: "auto-edit",
        sandbox: {
          mode: "workspace-write",
          network: { mode: "proxy", allow: ["example.com"] },
        },
      },
    });
    try {
      const profile = session.permissions.getPermissionProfile();
      expect(profile.permissionMode).toBe("auto-edit");
      expect(profile.sandboxMode).toBe("workspace-write");
      expect(profile.network).toMatchObject({ mode: "proxy", allowCount: 1 });
      expect(profile.filesystem.writableRootCount).toBeGreaterThan(0);
      expect(profile.summary.join("\n")).toContain("Ordinary workspace edits are automatic");
      expect(profile.summary.join("\n")).toContain("1 host pattern allowed");
    } finally {
      await session.lifecycle.dispose();
    }
  });

  it("reflects live mode and preset switches instead of freezing the startup posture", async () => {
    const session = await createSession({
      cwd: workDir,
      config: {
        permissionMode: "auto-edit",
        sandbox: { mode: "workspace-write" },
      },
    });
    try {
      await session.permissions.setPermissionMode("auto");
      expect(session.permissions.getPermissionProfile().permissionMode).toBe("auto");
      expect(session.permissions.getPermissionProfile().classifierActive).toBe(true);
      expect(session.permissions.getPermissionProfile().summary.join("\n")).toContain("permission classifier");

      await session.permissions.setPreset("safe");
      const profile = session.permissions.getPermissionProfile();
      expect(profile.permissionMode).toBe("ask");
      expect(profile.sandboxMode).toBe("read-only");
      expect(profile.summary.join("\n")).toContain("Every unmatched tool call requires approval");
      expect(profile.summary.join("\n")).toContain("Read-only OS sandbox");
    } finally {
      await session.lifecycle.dispose();
    }
  });
  it("snapshots the profile onto each approval request before the host sees it", async () => {
    const session = await createSession({
      cwd: workDir,
      config: {
        permissionMode: "auto-edit",
        sandbox: {
          mode: "workspace-write",
          network: { mode: "proxy", allow: ["example.com"] },
        },
      },
    });
    try {
      let seen: import("@codepilot/contracts/permissions.js").PermissionRequest | undefined;
      session.onPermissionRequest = async (req) => {
        seen = req;
        return "deny";
      };
      await session.onPermissionRequestWithBatch({
        requestId: "req-profile",
        toolName: "bash",
        input: { command: "echo hi" },
        reason: "test",
      });
      expect(seen?.profile?.permissionMode).toBe("auto-edit");
      expect(seen?.profile?.network).toMatchObject({
        mode: "proxy",
        allowCount: 1,
      });
      expect(seen?.profile?.summary.join("\n")).toContain("Ordinary workspace edits are automatic");
    } finally {
      await session.lifecycle.dispose();
    }
  });
});

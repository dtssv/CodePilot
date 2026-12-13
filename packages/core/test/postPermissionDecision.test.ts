import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "@codepilot/hooks/hooks.js";

describe("HookEngine.runPostPermissionDecision", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("fires with decision/reason/scope so a deny is observable without telemetry", async () => {
    dir = mkdtempSync(join(tmpdir(), "ppd-"));
    const log = join(dir, "audit.log");
    const script = join(dir, "audit.sh");
    writeFileSync(
      script,
      `#!/bin/sh\ncat > "${log}"\nexit 0\n`,
      "utf8",
    );
    chmodSync(script, 0o755);
    const h = new HookEngine(
      { PostPermissionDecision: [{ matcher: "bash", command: script }] },
      dir,
    );
    h.setTrustFile(join(dir, "hook_trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();

    const r = await h.runPostPermissionDecision({
      tool: "bash",
      decision: "deny",
      reason: "matched deny rule",
      scope: "rule",
      input: { command: "rm -rf /" },
    });
    expect(r.warnings).toEqual([]);
    const raw = await import("node:fs/promises").then((fs) =>
      fs.readFile(log, "utf8"),
    );
    const payload = JSON.parse(raw) as {
      event: string;
      tool: string;
      decision: string;
      reason: string;
      scope: string;
    };
    expect(payload.event).toBe("PostPermissionDecision");
    expect(payload.tool).toBe("bash");
    expect(payload.decision).toBe("deny");
    expect(payload.reason).toBe("matched deny rule");
    expect(payload.scope).toBe("rule");
  });

  it("is a no-op when no hooks are configured", async () => {
    dir = mkdtempSync(join(tmpdir(), "ppd-empty-"));
    const h = new HookEngine({}, dir);
    await h.loadTrustedHashes();
    expect(
      await h.runPostPermissionDecision({
        tool: "bash",
        decision: "allow",
        scope: "once",
      }),
    ).toEqual({ warnings: [] });
  });
});

// The structured decision provenance must reach the observational hook
// payloads — auditors keying off PostPermissionDecision/PermissionDenied get
// the machine-readable cause, not just the English reason.

import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "@codepilot/hooks/hooks.js";

describe("permission decision cause in hook payloads", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("PostPermissionDecision wire input carries the structured cause", async () => {
    dir = mkdtempSync(join(tmpdir(), "perm-cause-"));
    const log = join(dir, "payload.log");
    const script = join(dir, "hook.sh");
    writeFileSync(script, `#!/bin/sh\ncat > "${log}"\nexit 0\n`, "utf8");
    chmodSync(script, 0o755);
    const h = new HookEngine(
      { PostPermissionDecision: [{ matcher: "*", command: script }] },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    await h.runPostPermissionDecision({
      tool: "write_file",
      decision: "deny",
      reason: "matched deny rule \"write_file\"",
      scope: "rule",
      cause: { kind: "deny-rule", detail: "write_file" },
      input: { path: "a.txt" },
    });
    const { readFileSync } = await import("node:fs");
    const payload = JSON.parse(readFileSync(log, "utf8")) as {
      event: string;
      cause?: { kind: string; detail?: string };
    };
    expect(payload.event).toBe("PostPermissionDecision");
    expect(payload.cause).toEqual({ kind: "deny-rule", detail: "write_file" });
  });

  it("PermissionDenied wire input carries the structured cause", async () => {
    dir = mkdtempSync(join(tmpdir(), "perm-cause-d-"));
    const log = join(dir, "payload.log");
    const script = join(dir, "hook.sh");
    writeFileSync(script, `#!/bin/sh\ncat > "${log}"\nexit 0\n`, "utf8");
    chmodSync(script, 0o755);
    const h = new HookEngine(
      { PermissionDenied: [{ matcher: "*", command: script }] },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    await h.runPermissionDenied({
      tool: "bash",
      input: { command: "rm -rf ." },
      reason: "user deny",
      scope: "once",
      cause: { kind: "sensitive-floor", detail: "dangerous-command" },
    });
    const { readFileSync } = await import("node:fs");
    const payload = JSON.parse(readFileSync(log, "utf8")) as {
      cause?: { kind: string; detail?: string };
    };
    expect(payload.cause).toEqual({ kind: "sensitive-floor", detail: "dangerous-command" });
  });
});

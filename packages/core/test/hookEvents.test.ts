import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "../src/hooks/hooks.js";

describe("HookEngine expanded events", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("PermissionRequest includes request_id and tool", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-ev-"));
    const log = join(dir, "payload.log");
    const script = join(dir, "hook.sh");
    writeFileSync(
      script,
      `#!/bin/sh\ncat > "${log}"\nexit 0\n`,
      "utf8",
    );
    chmodSync(script, 0o755);
    const h = new HookEngine(
      { PermissionRequest: [{ matcher: "bash", command: script }] },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    await h.runPermissionRequest({
      tool: "bash",
      requestId: "perm_test",
      input: { command: "echo hi" },
      reason: "execute",
    });
    const raw = await import("node:fs/promises").then((fs) => fs.readFile(log, "utf8"));
    const payload = JSON.parse(raw) as { event: string; request_id: string };
    expect(payload.event).toBe("PermissionRequest");
    expect(payload.request_id).toBe("perm_test");
  });

  it("PostToolUseFailure can replace error text", async () => {
    dir = mkdtempSync(join(tmpdir(), "ptuf-"));
    const script = join(dir, "sanitize.sh");
    writeFileSync(
      script,
      `#!/bin/sh\necho '{"updatedResult":"[redacted failure]" }'\nexit 0\n`,
      "utf8",
    );
    chmodSync(script, 0o755);
    const h = new HookEngine(
      { PostToolUseFailure: [{ matcher: "bash", command: script }] },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    const r = await h.runPostToolUseFailure("bash", {}, "secret leak");
    expect(r.updatedResult).toBe("[redacted failure]");
  });

  it("Setup fires with resumed flag", async () => {
    dir = mkdtempSync(join(tmpdir(), "setup-"));
    const log = join(dir, "setup.log");
    const script = join(dir, "setup.sh");
    writeFileSync(
      script,
      `#!/bin/sh\ncat > "${log}"\nexit 0\n`,
      "utf8",
    );
    chmodSync(script, 0o755);
    const h = new HookEngine({ Setup: [{ matcher: "*", command: script }] }, dir);
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    await h.runSetup({ resumed: true, sessionId: "sess_1" });
    const payload = JSON.parse(
      await import("node:fs/promises").then((fs) => fs.readFile(log, "utf8")),
    ) as { event: string; resumed: boolean; session_id: string };
    expect(payload.event).toBe("Setup");
    expect(payload.resumed).toBe(true);
    expect(payload.session_id).toBe("sess_1");
  });

  it("failClosed blocks a PreToolUse hook that exits non-zero; default stays fail-open", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-failclosed-"));
    const script = join(dir, "fail.sh");
    writeFileSync(script, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(script, 0o755);

    const open = new HookEngine(
      { PreToolUse: [{ matcher: "bash", command: script }] },
      dir,
    );
    open.setTrustFile(join(dir, "trust-open.json"));
    await open.approveHook(script);
    await open.loadTrustedHashes();
    const allowed = await open.runPreToolUse("bash", { command: "echo hi" });
    expect(allowed.action).toBe("allow");
    expect(allowed.warnings.join("\n")).toMatch(/exited 1/);

    const closed = new HookEngine(
      { PreToolUse: [{ matcher: "bash", command: script, failClosed: true }] },
      dir,
    );
    closed.setTrustFile(join(dir, "trust-closed.json"));
    await closed.approveHook(script);
    await closed.loadTrustedHashes();
    const blocked = await closed.runPreToolUse("bash", { command: "echo hi" });
    expect(blocked.action).toBe("block");
    expect(blocked.reason).toMatch(/failClosed/);
  });

  it("failClosed blocks non-empty invalid JSON from a PreToolUse hook", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-json-"));
    const script = join(dir, "bad-json.sh");
    writeFileSync(script, "#!/bin/sh\necho not-json\nexit 0\n", "utf8");
    chmodSync(script, 0o755);
    const h = new HookEngine(
      { PreToolUse: [{ matcher: "bash", command: script, failClosed: true }] },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    const r = await h.runPreToolUse("bash", { command: "echo hi" });
    expect(r.action).toBe("block");
    expect(r.reason).toMatch(/invalid JSON/);
  });
});
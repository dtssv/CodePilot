import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "@codepilot/hooks/hooks.js";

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

  it("failClosed blocks a PreToolUse hook that exits non-zero; undeclared default now blocks too (flipped)", async () => {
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
    const blockedDefault = await open.runPreToolUse("bash", { command: "echo hi" });
    // The flipped default: an undeclared decision-gate hook that cannot run
    // blocks — silent protection loss is the worse failure.
    expect(blockedDefault.action).toBe("block");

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

  it("reports redaction-safe execution metadata through onExecution", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-exec-audit-"));
    const script = join(dir, "ok.sh");
    writeFileSync(script, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(script, 0o755);
    const h = new HookEngine(
      {
        PreToolUse: [{
          matcher: "bash",
          command: script,
          provenance: { kind: "config", layer: "repo", path: join(dir, "config.json") },
        }],
      },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    const seen: Array<Extract<import("../src/types.js").Event, { type: "hook_execution" }>> = [];
    h.onExecution = (e) => seen.push(e);

    const r = await h.runPreToolUse("bash", { command: "echo hi" });

    expect(r.action).toBe("allow");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      type: "hook_execution",
      hookEvent: "PreToolUse",
      handlerType: "command",
      outcome: "ok",
      exitCode: 0,
      tool: "bash",
      provenance: { kind: "config", layer: "repo" },
    });
    expect(seen[0]?.subjectHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(seen[0])).not.toContain(script);
  });

  it("includes hook provenance in failClosed block reasons", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-provenance-"));
    const script = join(dir, "fail.sh");
    writeFileSync(script, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(script, 0o755);
    const h = new HookEngine(
      {
        PreToolUse: [{
          matcher: "bash",
          command: script,
          failClosed: true,
          provenance: { kind: "plugin", name: "guardian", path: "/tmp/guardian" },
        }],
      },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    const r = await h.runPreToolUse("bash", { command: "echo hi" });
    expect(r.action).toBe("block");
    expect(r.reason).toContain("[plugin guardian]");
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
describe("HookEngine SessionEnd", () => {
  let dir: string;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("fires with the session id and never throws on hook failure", async () => {
    dir = mkdtempSync(join(tmpdir(), "sess-end-"));
    const log = join(dir, "end.log");
    const script = join(dir, "end.sh");
    writeFileSync(script, `#!/bin/sh\ncat > "${log}"\nexit 0\n`, "utf8");
    chmodSync(script, 0o755);
    const failing = join(dir, "fail.sh");
    writeFileSync(failing, "#!/bin/sh\nexit 1\n", "utf8");
    chmodSync(failing, 0o755);

    const h = new HookEngine(
      { SessionEnd: [{ matcher: "*", command: script }, { matcher: "*", command: failing }] },
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.approveHook(failing);
    await h.loadTrustedHashes();

    const r = await h.runSessionEnd({ sessionId: "sess_42" });
    const payload = JSON.parse(
      await import("node:fs/promises").then((fs) => fs.readFile(log, "utf8")),
    ) as { event: string; session_id: string };
    expect(payload.event).toBe("SessionEnd");
    expect(payload.session_id).toBe("sess_42");
    // The failing hook surfaces as a warning, not a throw.
    expect(r.warnings.length).toBeGreaterThan(0);
  });

  it("is a no-op with no configured hooks", async () => {
    dir = mkdtempSync(join(tmpdir(), "sess-end-"));
    const h = new HookEngine({}, dir);
    const r = await h.runSessionEnd({});
    expect(r.warnings).toEqual([]);
  });
});

// fail-open/fail-closed semantics: the per-hook `failClosed` flag, the
// event-type `failPolicy` default, and uniform coverage across every
// decision-gate event (PreToolUse, UserPromptSubmit, PreCompact, Stop).
// Observational events never block regardless of policy.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import type { HooksConfig } from "../src/types.js";
import { writeHookScript } from "./helpers/hookScript.js";

function makeScript(dir: string, name: string, body: string): string {
  return writeHookScript(dir, name, body).command;
}

/** A hook that crashes with non-zero exit and no usable output. */
const CRASH_BODY = "#!/bin/sh\nexit 3\n";

describe("hook fail policy", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function engineWith(config: HooksConfig, scripts: string[]): Promise<HookEngine> {
    const h = new HookEngine(config, dir);
    h.setTrustFile(join(dir, "trust.json"));
    for (const s of scripts) await h.approveHook(s);
    await h.loadTrustedHashes();
    return h;
  }

  it("default is fail-closed: a crashing PreToolUse hook blocks", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-open-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith({ PreToolUse: [{ matcher: "*", command: script }] }, [script]);
    const r = await h.runPreToolUse("bash", { command: "ls" });
    // Decision gates are security boundaries: a hook that cannot run must not
    // silently allow what it exists to gate. Leniency is a declared decision.
    expect(r.action).toBe("block");
    expect((r as { reason?: string }).reason).toContain("failClosed");
  });

  it("declared leniency: failClosed:false on the entry restores warn-and-allow", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-declared-open-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith({ PreToolUse: [{ matcher: "*", command: script, failClosed: false }] }, [script]);
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("allow");
    expect(r.warnings.some((w) => w.includes("exited 3"))).toBe(true);
  });

  it("declared leniency: failPolicy open for the event restores warn-and-allow", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-policy-open-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        PreToolUse: [{ matcher: "*", command: script }],
        failPolicy: { PreToolUse: "open" },
      },
      [script],
    );
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("allow");
    expect(r.warnings.some((w) => w.includes("exited 3"))).toBe(true);
  });

  it("per-hook failClosed blocks on crash (baseline, PreToolUse)", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-hook-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith({ PreToolUse: [{ matcher: "*", command: script, failClosed: true }] }, [script]);
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("block");
    expect((r as { reason?: string }).reason).toContain("failClosed");
  });

  it("failPolicy event default closes every hook of that event", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-policy-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        failPolicy: { PreToolUse: "closed" },
        PreToolUse: [{ matcher: "*", command: script }],
      },
      [script],
    );
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("block");
  });

  it("per-hook explicit failClosed:false wins over the event default", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-override-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        failPolicy: { PreToolUse: "closed" },
        PreToolUse: [{ matcher: "*", command: script, failClosed: false }],
      },
      [script],
    );
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("allow");
  });

  it("UserPromptSubmit gate: crash + failClosed blocks the prompt", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-ups-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        failPolicy: { UserPromptSubmit: "closed" },
        UserPromptSubmit: [{ matcher: "*", command: script }],
      },
      [script],
    );
    const r = await h.runUserPromptSubmit("hello");
    expect(r.action).toBe("block");
    expect((r as { reason?: string }).reason).toContain("failClosed");
  });

  it("PreCompact gate: crash + failClosed blocks compaction", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-pc-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        failPolicy: { PreCompact: "closed" },
        PreCompact: [{ matcher: "*", command: script }],
      },
      [script],
    );
    const r = await h.runPreCompact("manual");
    expect(r.action).toBe("block");
  });

  it("Stop gate: crash + failClosed blocks the stop", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-stop-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        failPolicy: { Stop: "closed" },
        Stop: [{ matcher: "*", command: script }],
      },
      [script],
    );
    const r = await h.runStop();
    expect(r.action).toBe("block");
    expect((r as { reason?: string }).reason).toContain("failClosed");
  });

  it("Stop gate stays fail-open without policy or flag (warnings only)", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-stopopen-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith({ Stop: [{ matcher: "*", command: script }] }, [script]);
    const r = await h.runStop();
    expect(r.action).toBe("allow");
  });

  it("observational events never block even with policy closed", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-obs-"));
    const script = makeScript(dir, "crash.sh", CRASH_BODY);
    const h = await engineWith(
      {
        failPolicy: { PostToolUse: "closed" },
        PostToolUse: [{ matcher: "*", command: script }],
      },
      [script],
    );
    const r = await h.runPostToolUse("bash", {}, "output", false);
    // No blocking concept exists for PostToolUse: the run completes, the
    // warning is recorded, nothing is blocked or altered.
    expect(r.warnings.some((w) => w.includes("exited 3"))).toBe(true);
  });

  it("config schema accepts failPolicy and round-trips it", async () => {
    const { HooksConfigSchema } = await import("@codepilot/config/config.js");
    const parsed = HooksConfigSchema.parse({
      failPolicy: { PreToolUse: "closed", Stop: "open" },
    });
    expect(parsed.failPolicy).toEqual({ PreToolUse: "closed", Stop: "open" });
  });

  it("config schema rejects bogus failPolicy values", async () => {
    const { HooksConfigSchema } = await import("@codepilot/config/config.js");
    expect(() => HooksConfigSchema.parse({ failPolicy: { PreToolUse: "sometimes" } })).toThrow();
    expect(() => HooksConfigSchema.parse({ failPolicy: { NotAnEvent: "closed" } })).toThrow();
  });

  it("timeout counts as a failure for failClosed gates", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-fp-timeout-"));
    const script = makeScript(dir, "slow.sh", "#!/bin/sh\nsleep 5\n");
    const h = await engineWith(
      {
        failPolicy: { PreToolUse: "closed" },
        PreToolUse: [{ matcher: "*", command: script, timeout: 300 }],
      },
      [script],
    );
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("block");
    expect((r as { reason?: string }).reason).toContain("timed out");
  }, 10000);
});

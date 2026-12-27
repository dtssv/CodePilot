// Unattended crash auto-resume: the admission gate, the crash-time posture
// reconstruction, and the sweep ownership-transfer mechanics.
//
// The gate is the safety boundary of the whole feature: a session resumed
// with nobody present executes writes unsupervised, so every refusal path
// must be explicit and total. The sweep mechanics guarantee the ownership
// contract — a session the callback does not claim is disposed exactly as
// before; a claimed one stays alive.

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AUTO_RESUME_COPY, UNATTENDED_SAFE_PERMISSION_MODES, autoResumeVerdict, effectivePermissionModeFromEvents } from "@codepilot/session/autoResume.js";
import { recoverSuspendedSessions, sessionPath, SESSIONS_DIR } from "@codepilot/session/sessionUtils.js";
import type { Event } from "../src/types.js";

function seedSession(id: string, events: Event[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function cleanup(id: string): void {
  for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
    const p = join(SESSIONS_DIR, `${id}.${suffix}`);
    if (existsSync(p)) rmSync(p, { force: true });
  }
}

function crashedSeed(stamp: number): Event[] {
  return [
    {
      type: "message",
      id: "u1",
      role: "user",
      content: [{ type: "text", text: "go" }],
    },
    {
      type: "status",
      status: "running",
      claim: {
        executionId: "exec_x",
        turn: 1,
        model: "mock-model",
        fingerprint: "2:u1",
        startedAt: stamp,
      },
    },
  ] as Event[];
}

describe("autoResumeVerdict", () => {
  it("refuses when the operator never opted in — the default posture", () => {
    expect(autoResumeVerdict({ resumeOnRestart: undefined, permissionMode: "yolo" })).toEqual({ ok: false, reason: "opted-out" });
    expect(autoResumeVerdict({ resumeOnRestart: false, permissionMode: "yolo" })).toEqual({ ok: false, reason: "opted-out" });
  });

  it("opt-out wins over every other input — ordering is fail-closed", () => {
    expect(
      autoResumeVerdict({
        resumeOnRestart: false,
        permissionMode: undefined,
        restartLimited: true,
      }),
    ).toEqual({ ok: false, reason: "opted-out" });
  });

  it("refuses a crash-looping session even in a zero-human mode", () => {
    for (const mode of UNATTENDED_SAFE_PERMISSION_MODES) {
      expect(
        autoResumeVerdict({
          resumeOnRestart: true,
          permissionMode: mode,
          restartLimited: true,
        }),
      ).toEqual({ ok: false, reason: "restart-limited" });
    }
  });

  it("refuses modes that can wait on a human — an unanswered approval strands the run", () => {
    for (const mode of ["ask", "auto-edit"] as const) {
      expect(autoResumeVerdict({ resumeOnRestart: true, permissionMode: mode })).toEqual({ ok: false, reason: "mode-needs-human" });
    }
  });

  it("refuses when the crash-time posture cannot be reconstructed", () => {
    expect(autoResumeVerdict({ resumeOnRestart: true, permissionMode: undefined })).toEqual({ ok: false, reason: "mode-unknown" });
  });

  it("admits exactly the zero-human modes when opted in and not limited", () => {
    for (const mode of UNATTENDED_SAFE_PERMISSION_MODES) {
      expect(autoResumeVerdict({ resumeOnRestart: true, permissionMode: mode })).toEqual({ ok: true });
    }
  });

  it("the fixed copy explains the restart and forbids repeating completed work", () => {
    expect(AUTO_RESUME_COPY).toContain("server restarted");
    expect(AUTO_RESUME_COPY).toContain("without repeating completed work");
  });
});

describe("effectivePermissionModeFromEvents", () => {
  it("falls back to the configured posture when no switch was ever persisted", () => {
    expect(effectivePermissionModeFromEvents([], "ask")).toBe("ask");
    expect(effectivePermissionModeFromEvents([], undefined)).toBeUndefined();
  });

  it("the last persisted switch wins — crash-time posture, not the first one", () => {
    const events = [
      { type: "permission_mode", mode: "yolo" },
      { type: "status", status: "running" },
      { type: "permission_mode", mode: "ask" },
    ];
    expect(effectivePermissionModeFromEvents(events, "yolo")).toBe("ask");
  });

  it("a live tightening overrides a looser configured default — the gate's security case", () => {
    const events = [{ type: "permission_mode", mode: "ask" }];
    expect(effectivePermissionModeFromEvents(events, "yolo")).toBe("ask");
  });

  it("ignores unrelated events and malformed rows", () => {
    const events = [{ type: "status", status: "running" }, { type: "permission_mode" }, { type: "message" }];
    expect(effectivePermissionModeFromEvents(events, "auto")).toBe("auto");
  });
});

describe("recoverSuspendedSessions onSealed ownership transfer", () => {
  const ids: string[] = [];

  afterEach(() => {
    for (const id of ids) cleanup(id);
    ids.length = 0;
  });

  it("a session the callback does not claim is disposed, never kept", async () => {
    const stamp = Date.now();
    const id = `keep_${stamp}_dispose`;
    ids.push(id);
    seedSession(id, crashedSeed(stamp));

    let sawSeal = false;
    const summary = await recoverSuspendedSessions({
      onSealed: ({ session, id: sealedId, recovery }) => {
        if (sealedId !== id) return;
        sawSeal = true;
        expect(recovery.claim?.executionId).toBe("exec_x");
        // Not claiming: return nothing — the sweep must dispose.
        expect(typeof session.lifecycle.dispose).toBe("function");
      },
    });
    expect(sawSeal).toBe(true);
    expect(summary.recovered.some((r) => r.id === id)).toBe(true);
  });

  it('"keep" transfers ownership — the sweep skips disposal', async () => {
    const stamp = Date.now();
    const id = `keep_${stamp}_keep`;
    ids.push(id);
    seedSession(id, crashedSeed(stamp));

    let keptSession: { lifecycle: { dispose(): Promise<void> }; id: string } | undefined;
    await recoverSuspendedSessions({
      onSealed: ({ session, id: sealedId }) => {
        if (sealedId !== id) return;
        keptSession = session;
        return "keep" as const;
      },
    });
    expect(keptSession).toBeDefined();
    // Ownership transferred: still live, and disposing it is the caller's job.
    await keptSession!.lifecycle.dispose();
  });

  it("a throwing callback is a non-claim — disposal happens and the sweep survives", async () => {
    const stamp = Date.now();
    const id = `keep_${stamp}_throw`;
    ids.push(id);
    seedSession(id, crashedSeed(stamp));

    const summary = await recoverSuspendedSessions({
      onSealed: ({ id: sealedId }) => {
        if (sealedId !== id) return;
        throw new Error("callback exploded");
      },
    });
    // The seal still counts (it happened before the callback), the sweep completed.
    expect(summary.recovered.some((r) => r.id === id)).toBe(true);
  });

  it("the interactive auto-continue-on-load never fires inside the sweep — one unattended gate", async () => {
    const stamp = Date.now();
    const id = `keep_${stamp}_nobypass`;
    ids.push(id);
    seedSession(id, crashedSeed(stamp));

    // resumeInterruptedTurns is the interactive auto-continue opt-in; session
    // init fires it for ANY load — including the sweep's. resumeInterrupted
    // clears the recovery evidence synchronously as it fires, so if the sweep
    // did not suppress the mechanism, the freshly-sealed session would report
    // NO interrupted recovery by the time the sweep reads it back: the session
    // vanishes into `skipped`, and — far worse — an ask-mode session's turn
    // would re-enter with nobody present and no posture check at all.
    // The discriminating assertion is therefore the seal report itself:
    // suppressed, the recovery survives the load and the session is reported.
    const summary = await recoverSuspendedSessions({
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        resumeInterruptedTurns: true,
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      } as never,
    });
    expect(summary.recovered.some((r) => r.id === id)).toBe(true);
    // Durable corroboration: nothing past the seal's idle reopened the run.
    const events = readFileSync(sessionPath(id), "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Event);
    const statuses = events.filter((e) => e.type === "status").map((e) => (e as { status?: string }).status);
    expect(statuses[statuses.length - 1]).toBe("idle");
  });
});

// Unattended crash auto-resume: the daemon-boot orchestration that re-enters
// sealed sessions without a human present. Pure composition of three pieces —
// the core gate (opt-in + crash-time permission posture + crash-loop guard),
// the process-wide live registry (single-copy enforcement), and the existing
// interrupted-resume machinery (checkpoint-aware continuation with no
// fabricated user bubble). Extracted from the serve boot path so the wiring
// is testable without a daemon.

import {
  AUTO_RESUME_COPY,
  autoResumeVerdict,
  effectivePermissionModeFromEvents,
} from "@codepilot/core";
import type { Session } from "@codepilot/core";
import type { InterruptedRunInfo } from "@codepilot/contracts/events.js";
import { dropUnattendedSession, registerUnattendedSession } from "./liveSessions.js";

/** Structural minimum the orchestration consumes; the real sweep hands over
 * fully-wired sessions, tests hand over fakes. */
export interface AutoResumableSession {
  id: string;
  history: { getEvents(): Array<{ type: string; mode?: string }> };
  permissions: {
    getPermissionMode(): import("@codepilot/contracts/modes.js").PermissionMode;
    setPermissionMode(
      mode: import("@codepilot/contracts/modes.js").PermissionMode,
    ): unknown;
  };
  lifecycle: {
    canResumeInterrupted(): boolean;
    resumeInterrupted(): Promise<"started" | "queued" | "noop">;
  };
  emitSystemNotice(input: { id: string; kind: string; text: string }): void;
}

export interface AutoResumeOnSealedEntry {
  session: AutoResumableSession;
  id: string;
  recovery: InterruptedRunInfo;
}

/**
 * Build the sweep `onSealed` callback. Returning nothing lets the sweep
 * dispose the session (seal-and-idle, exactly as if auto-resume were off);
 * returning "keep" transfers ownership to the daemon: the session is
 * registered holder-less — so a client opening it later reuses the one live
 * copy — evidence is persisted, and the continuation is fired.
 *
 * Every refusal names its cause in the boot log only: a refused session is
 * one the user must Continue manually, and a durable transcript notice there
 * would surface as model-visible noise in that later turn. The notice is
 * written only when the resume actually happens — then it is both the
 * transcript evidence and (through the runtime-context drain) the fixed-copy
 * continuation the model reads.
 */
export function autoResumeOnSealed(opts?: {
  log?: (line: string) => void;
}): (entry: AutoResumeOnSealedEntry) => Promise<"keep" | void> {
  const log = opts?.log ?? ((line: string) => process.stderr.write(`[serve] auto-resume: ${line}\n`));
  return async ({ session, id, recovery }) => {
    if (!session.lifecycle.canResumeInterrupted()) return;
    const crashTimeMode = effectivePermissionModeFromEvents(
      session.history.getEvents(),
      session.permissions.getPermissionMode(),
    );
    const verdict = autoResumeVerdict({
      resumeOnRestart: true,
      permissionMode: crashTimeMode,
      restartLimited: recovery.restartLimited,
    });
    if (!verdict.ok) {
      log(`${id} left sealed (${verdict.reason})`);
      return;
    }
    // The session reloaded with the configured default mode; when the
    // crash-time posture came from a live switch, re-apply it so the resumed
    // turn runs under the posture the gate actually admitted.
    if (crashTimeMode && crashTimeMode !== session.permissions.getPermissionMode()) {
      await session.permissions.setPermissionMode(crashTimeMode);
    }
    registerUnattendedSession(session as unknown as Session);
    session.emitSystemNotice({
      id: `auto-resume-${id}-${Date.now()}`,
      kind: "auto_resume",
      text: AUTO_RESUME_COPY,
    });
    void session.lifecycle
      .resumeInterrupted()
      .then((outcome) => {
        // A noop means no turn ever started, so no terminal idle event will
        // fire either — the relay's own reaping depends on it and would leak
        // the registration without this drop.
        if (outcome === "noop") dropUnattendedSession(id);
      })
      .catch((err) => {
        log(`${id} continuation failed: ${(err as Error).message}`);
        dropUnattendedSession(id);
      });
    return "keep";
  };
}

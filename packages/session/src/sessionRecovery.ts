import { mkdir, readFile } from "node:fs/promises";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import { getSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { SESSIONS_DIR, scanSessionsDir } from "@codepilot/session-store/paths.js";
import { createSession } from "./sessionCreate.js";

/** A crash-suspended session found by {@link recoverSuspendedSessions}: its id,
 * cwd, and the recovery outcome from sealing it. */
interface RecoveredSession {
  id: string;
  cwd: string;
  recovery: InterruptedRunInfo;
}

/** Outcome of a boot-time reconcile sweep. Carries the sealed sessions plus
 * telemetry counters so a host can log how many in-flight sessions were found
 * vs. actually sealed. */
export interface ReconcileSummary {
  /** Sessions that were sealed to idle (their load appended a recovery seal). */
  recovered: RecoveredSession[];
  /** Candidates whose last status was in-flight when the sweep started. */
  scanned: number;
  /** Candidates actually sealed this sweep. Equals `recovered.length`. */
  sealed: number;
  /** Candidates skipped — already clean when loaded, or isolated by a
   * per-session error (a live writer's lease, an unreadable file). */
  skipped: number;
  /** Isolated per-session load failures. `skipped` alone cannot tell a clean
   * session from one whose load threw, which is the only trace a fail-soft
   * sweep leaves of an environment problem. */
  errors: Array<{ id: string; cwd: string; message: string }>;
}

/** Scan the sessions directory for sessions whose last status is in-flight
 * (running / waiting_permission) — the de-facto crash-suspended marker — when
 * the SQLite index is unavailable. Reads each JSONL fully but only extracts the
 * last status + cwd; bounded by the number of sessions on disk. */
async function suspendedSessionsFullScan(): Promise<Array<{ id: string; cwd: string }>> {
  // Only live transcripts can carry an in-flight tail — a cold file was frozen
  // at rest. Scans both layouts like the listing sweep.
  const entries = (await scanSessionsDir(SESSIONS_DIR)).filter((e) => !e.cold);
  const out: Array<{ id: string; cwd: string }> = [];
  for (const entry of entries) {
    const id = entry.id;
    try {
      const text = await readFile(entry.path, "utf-8");
      let lastStatus: string | null = null;
      let cwd = "(unknown)";
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as Event;
          if (e.type === "status") lastStatus = e.status;
          if (e.cwd) cwd = e.cwd;
        } catch {
          /* skip malformed line */
        }
      }
      if (lastStatus === "running" || lastStatus === "waiting_permission") {
        out.push({ id, cwd });
      }
    } catch {
      /* unreadable → skip */
    }
  }
  return out;
}

/**
 * Boot-time crash-recovery sweep: finds sessions with an in-flight JSONL tail
 * and seals each to a clean idle. Seal-only by default — never auto-resumes
 * (double-execution risk). Uses the SQLite fast path with a full-scan fallback.
 *
 * `onSealed` fires for each session the load actually sealed, before disposal.
 * Returning "keep" transfers ownership to the callback — the sweep skips
 * disposal and the caller becomes responsible for the session's lifecycle
 * (the boot auto-resume path registers it process-wide and re-enters the
 * loop; anything else must dispose it). Sessions the callback does not claim
 * are disposed exactly as before.
 */
export async function recoverSuspendedSessions(opts?: {
  /** Config applied to each recovered session's load (model resolution, etc.).
   * The recovery itself does not run the agent, so most config is irrelevant. */
  config?: CodepilotConfig | undefined;
  /** Ownership transfer point for sealed sessions; see the docblock above. */
  onSealed?: (entry: {
    session: import("./session.js").Session;
    id: string;
    cwd: string;
    recovery: import("@codepilot/contracts/events.js").InterruptedRunInfo;
  }) => Promise<"keep" | undefined> | "keep" | undefined;
  /** Chat provider override threaded into each recovery load — a test seam
   * (the resumed turn otherwise samples the configured real provider). */
  provider?: import("@codepilot/contracts/chatProvider.js").ChatProvider | undefined;
}): Promise<ReconcileSummary> {
  await mkdir(SESSIONS_DIR, { recursive: true });
  let candidates: Array<{ id: string; cwd: string }>;
  const index = getSessionIndex();
  if (index) {
    try {
      candidates = index.suspended().map((s) => ({ id: s.id, cwd: s.cwd }));
    } catch {
      candidates = await suspendedSessionsFullScan();
    }
  } else {
    candidates = await suspendedSessionsFullScan();
  }

  const recovered: RecoveredSession[] = [];
  const errors: ReconcileSummary["errors"] = [];
  let skipped = 0;
  for (const c of candidates) {
    try {
      const session = await createSession({
        cwd: c.cwd && c.cwd !== "(unknown)" ? c.cwd : process.cwd(),
        sessionId: c.id,
        // Suppress the interactive auto-continue-on-load inside the sweep:
        // session init fires it for ANY load, which would bypass the
        // unattended-resume gate entirely (mode posture, crash-loop guard)
        // whenever a user pair-enabled it. Unattended re-entry has exactly
        // one decision point — the orchestration's onSealed — and interactive
        // loads keep the mechanism untouched.
        config: { ...opts?.config, resumeInterruptedTurns: false },
        ...(opts?.provider ? { provider: opts.provider } : {}),
      });
      let keep = false;
      try {
        const recovery = session.lifecycle.getInterruptedRecovery();
        // The index/scan can lag the on-disk truth (a session may have been
        // cleanly idled since). Only report sessions the load actually sealed.
        if (recovery) {
          recovered.push({ id: c.id, cwd: c.cwd, recovery });
          if (opts?.onSealed) {
            // A throwing callback must not strand the session undisposed nor
            // abort the sweep: treat it as a non-claim and dispose as usual.
            try {
              keep =
                (await opts.onSealed({
                  session,
                  id: c.id,
                  cwd: c.cwd,
                  recovery,
                })) === "keep";
            } catch {
              keep = false;
            }
          }
        } else {
          skipped += 1; // already clean when loaded
        }
      } finally {
        if (!keep) await session.lifecycle.dispose();
      }
    } catch (err) {
      // Isolate per-session failure — keep sweeping the rest. A live writer's
      // lease (another process owns recovery) or an unreadable file lands here.
      skipped += 1;
      errors.push({
        id: c.id,
        cwd: c.cwd,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return {
    recovered,
    scanned: candidates.length,
    sealed: recovered.length,
    skipped,
    errors,
  };
}

// Restart adoption for detached subagents: when the daemon comes back up and
// a session reconstructs, scan the spec dirs it parented and reconcile each
// one — reattach the control bridges to a still-running child, deliver the
// completion of one that finished while we were down, or record the crash of
// one that died with us. Every delivery is marked once-only on disk, because
// adoption can run again on the next restart.
// @module subagent/detachedAdopt

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { BackgroundSubagentRegistry } from "./subagentJobs.js";
import { DetachedSubagentResultSchema, DetachedSubagentSpecSchema } from "./detachedSpec.js";
import { detachedUsageFromWire, verifyDetachedChildProcess, watchDetached } from "./detachedSpawn.js";
import { claimDetachedOwnership } from "./detachedOwner.js";

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Write the once-only delivery marker atomically: O_EXCL means the first
 * concurrent adopter wins and later writers fail silently — the delivery it
 * guards has already happened exactly once either way. */
async function markDeliveredOnce(deliveredPath: string): Promise<void> {
  try {
    const { open } = await import("node:fs/promises");
    const fh = await open(deliveredPath, "wx");
    await fh.writeFile(String(Date.now()));
    await fh.close();
  } catch {
    /* already marked by a concurrent or earlier adopter — exactly-once holds */
  }
}

/** Reconcile one session's detached children after a daemon restart. Returns
 * the count of entries adopted in any state. Ownership is attested before
 * any reattachment or signal: the process command line must carry the
 * `__subagent` entry marker and the exact spec path, closing the pid-reuse
 * window in which a recycled pid belongs to an innocent process. */
export async function adoptDetachedSubagents(args: {
  stateDir: string;
  parentSessionId: string;
  registry: BackgroundSubagentRegistry;
  deliver: (meta: { sessionId: string; summary: string; ok: boolean; runSeq: number }) => void;
  /** Explicit attribution for entries NOT adopted (takeover must be
   * explicit or failure-attributed, never silent). Fired synchronously during
   * the scan — foreign-live-owner is the operator-actionable case. */
  onSkip?: ((info: { sessionId: string; reason: string }) => void) | undefined;
  // Fired once when a live-adopted child finishes with usage in its result:
  // the dispatching turn's completion continuation died with the old process,
  // so without this hook the run's spend never reaches accounting or the pool.
  onUsage?:
    | ((info: { sessionId: string; usage: { input: number; output: number; costUSD?: number | undefined }; model?: string | undefined }) => void)
    | undefined;
}): Promise<number> {
  const root = join(args.stateDir, "detached");
  if (!existsSync(root)) return 0;
  let adopted = 0;
  // Single emission funnel for both completion shapes (finished-during-downtime
  // and live-reattached): exactly-once follows the delivered marker — emission
  // rides the same scan/continuation that delivers, never a second channel.
  const emitUsage = (
    spec: {
      sessionId: string;
      endpoint?: { model?: string | undefined } | undefined;
    },
    usage: { input: number; output: number; costUSD?: number | undefined } | undefined,
  ): void => {
    if (!usage || (usage.input <= 0 && usage.output <= 0)) return;
    args.onUsage?.({
      sessionId: spec.sessionId,
      usage,
      ...(spec.endpoint?.model ? { model: spec.endpoint.model } : {}),
    });
  };
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    const dir = join(root, entry);
    const specPath = join(dir, "spec.json");
    if (!existsSync(specPath)) continue;
    let spec: ReturnType<typeof DetachedSubagentSpecSchema.parse>;
    try {
      spec = DetachedSubagentSpecSchema.parse(JSON.parse(await readFile(specPath, "utf8")));
    } catch {
      continue; // unknown shape — a newer binary's format, leave it alone
    }
    if (spec.parentSessionId !== args.parentSessionId) continue;

    const resultPath = join(dir, "result.json");
    const deliveredPath = join(dir, "delivered");
    const alreadyDelivered = existsSync(deliveredPath);

    /** Deliver a terminal result file once (if present and parseable). */
    const finishFromResult = async (): Promise<boolean> => {
      try {
        const parsed = DetachedSubagentResultSchema.parse(JSON.parse(await readFile(resultPath, "utf8")));
        if (!existsSync(deliveredPath)) {
          args.deliver({
            sessionId: spec.sessionId,
            summary: parsed.conclusion || parsed.error || "",
            ok: parsed.outcome === "completed",
            runSeq: spec.runSeq ?? 0,
          });
          emitUsage(spec, parsed.usage ? detachedUsageFromWire(parsed.usage) : undefined);
          await markDeliveredOnce(deliveredPath);
        }
        return true;
      } catch {
        return false;
      }
    };

    // 1. Finished while the daemon was down: deliver once, register finished.
    if (existsSync(resultPath)) {
      if (await finishFromResult()) adopted += 1;
      continue;
    }

    // 2. Child evidence without a result: alive → reattach, dead → crashed.
    const spawnMetaPath = join(dir, "spawn.json");
    if (!existsSync(spawnMetaPath)) {
      // Spec landed, pid never recorded: the parent died during dispatch.
      if (!alreadyDelivered) {
        args.deliver({
          sessionId: spec.sessionId,
          summary: "detached subagent dispatch did not record a child process",
          ok: false,
          runSeq: spec.runSeq ?? 0,
        });
        await markDeliveredOnce(deliveredPath);
        adopted += 1;
      }
      continue;
    }
    let pid = -1;
    try {
      pid =
        (
          JSON.parse(await readFile(spawnMetaPath, "utf8")) as {
            pid?: number | undefined;
          }
        ).pid ?? -1;
    } catch {
      continue;
    }
    if (pidAlive(pid) && (await verifyDetachedChildProcess(pid, specPath))) {
      // Owner fencing before any reattachment: a live foreign owner means
      // another daemon already controls this child — explicit non-takeover,
      // we must not attach a second control lane. A dead or absent owner is a
      // lease expiry we take over. The claim's re-read arbitration closes the
      // two-daemon race: the loser backs off here, exactly one owner remains.
      const leaseId = await claimDetachedOwnership(dir).catch(() => null);
      if (leaseId === null) {
        args.onSkip?.({
          sessionId: spec.sessionId,
          reason: "detached child is owned by another live daemon process (or the ownership lock is contended) — not adopted here",
        });
        continue;
      }
      const watched = watchDetached({ pid, dir, fence: { leaseId } });
      const controller = new AbortController();
      const innerAbort = controller.abort.bind(controller);
      controller.abort = ((reason?: unknown) => {
        watched.kill();
        return innerAbort(reason);
      }) as typeof controller.abort;
      const mailbox = {
        items: [] as Array<{ source: "user" | "system"; text: string }>,
      };
      const origPush = mailbox.items.push.bind(mailbox.items);
      mailbox.items.push = (...items) => {
        for (const item of items) void watched.steer(item.text);
        return origPush(...items);
      };
      const done = watched.done.then((r) => {
        if (!existsSync(deliveredPath)) {
          void markDeliveredOnce(deliveredPath);
        }
        emitUsage(spec, r.usage);
        return r;
      });
      args.registry.register({
        sessionId: spec.sessionId,
        objective: spec.objective,
        runSeq: spec.runSeq ?? 0,
        controller,
        done,
        mailbox,
      });
      adopted += 1;
    } else if (!pidAlive(pid) && !alreadyDelivered) {
      // The child may have finished and written its result while the liveness
      // / attestation probe ran; a result file now means it completed, not
      // that it died with the daemon.
      if (existsSync(resultPath) && (await finishFromResult())) {
        adopted += 1;
        continue;
      }
      // Died with the daemon (or was reaped) before writing a result.
      args.deliver({
        sessionId: spec.sessionId,
        summary: "detached subagent process died with the daemon restart (no result written)",
        ok: false,
        runSeq: spec.runSeq ?? 0,
      });
      await markDeliveredOnce(deliveredPath);
      adopted += 1;
    }
    // Alive but unattested: either a recycled pid (our child is dead, but the
    // foreign process will exit and a later scan records the crash then) or
    // ps itself failing (our child may be alive — a crash record now would
    // suppress its real completion forever via the delivered marker). Both
    // argue for leaving the entry unreconciled until the next scan.
  }
  return adopted;
}

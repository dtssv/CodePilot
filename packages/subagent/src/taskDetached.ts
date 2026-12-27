// Detached (child-process) background dispatch: writes the spec, spawns the
// worker, bridges steer and interrupt onto the file/process transport, and
// registers the job with the same controller/done/mailbox contract the
// in-process path uses.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Event } from "@codepilot/contracts/events.js";
import type { BackgroundSubagentRegistry, SubagentMailbox } from "./subagentJobs.js";
import { spawnDetachedSubagent } from "./detachedSpawn.js";
import { formatTraceparent } from "@codepilot/telemetry/telemetry.js";
import { emitParentUsage } from "./subagentPrimitives.js";
import { estimateCostUSD } from "@codepilot/context/tokens.js";
import type { TreeCostLedger } from "./subagentCostLedger.js";
import type { PermissionMode } from "@codepilot/contracts/modes.js";

export interface DetachedContext {
  stateDir: string;
  // Evaluated at SPAWN time, not construction: rules granted and mode
  // switches landing after session start must reach the child exactly as the
  // parent's own engine sees them — a construction-time snapshot is empty.
  permissionMode: () => PermissionMode;
  permissionRules: string[];
  permissionRuleBuckets?: (() => { allow: string[]; ask: string[]; deny: string[] }) | undefined;
  sandboxSnapshot: Record<string, unknown>;
  deliveryRoots: () => string[];
  artifactStoreDir?: string | undefined;
  scratchDir?: string | undefined;
  projectStateDir?: string | undefined;
  forkEvents?: (() => unknown[]) | undefined;
  parentStaticPrefix?: () => string | undefined;
  timeoutMs?: number | undefined;
  maxCostUSD?: number | undefined;
  enabled: boolean;
  /** Evaluated at each spawn — never frozen at session construction: the
   * parent switches provider/model mid-session, and the snapshot must carry
   * the resolution the parent is actually using at dispatch time. */
  endpoint?: (() => import("./detachedSpec.js").DetachedEndpointSnapshot) | undefined;
  /** Shared tree-wide dollar pool. Detached runs cannot feed it mid-flight
   * (separate process), so completion retro-feeds: finished spend counts
   * against the pool and trips the spawn gate for later dispatches. */
  treeCostLedger?: TreeCostLedger | undefined;
}

interface TeamMemberInput {
  role: "leader" | "worker" | "specialist";
  objective?: string | undefined;
  name?: string | undefined;
  agent_type?: string | undefined;
  tools?: string[] | undefined;
  model?: string | undefined;
  maxSteps?: number | undefined;
}

interface TaskInput {
  objective?: string | undefined;
  agent_type?: "explore" | "plan" | "worker" | (string & {}) | undefined;
  model?: string | undefined;
  maxSteps?: number | undefined;
  isolation?: string | undefined;
  context?: string | undefined;
  fork_max_tokens?: number | undefined;
  continue_session_id?: string | undefined;
  omit_memory?: boolean | undefined;
  output_schema?: Record<string, unknown> | undefined;
}

export async function dispatchDetachedSubagent(args: {
  dc: DetachedContext;
  ctx: {
    cwd: string;
    sessionId?: string | undefined;
    span?: import("@codepilot/telemetry/telemetry.js").Span | undefined;
    emitEvent?: ((e: Event) => void | Promise<void>) | undefined;
    toolCallId?: string | undefined;
  };
  input: TaskInput;
  ownerId: string;
  runSeq: number;
  currentDepth: number;
  controller: AbortController;
  mailbox: SubagentMailbox;
  progress: (extra: {
    state?: "running" | "ok" | "failed" | "interrupted" | undefined;
    event?: Event | undefined;
    summary?: string | undefined;
    steps?: number | undefined;
  }) => void;
  sem: {
    withPermit<T>(
      fn: () => Promise<T>,
      opts: {
        signal: AbortSignal;
        timeoutMs?: number | undefined;
        onTimeout?: (() => void) | undefined;
      },
    ): Promise<T>;
  };
  timeoutMs?: number | undefined;
  registry: BackgroundSubagentRegistry;
}): Promise<{ content: string }> {
  if (args.dc.treeCostLedger?.exceeded) {
    return {
      content:
        `Refused: the delegation tree has exhausted its shared cost budget ` +
        `($${args.dc.treeCostLedger.usd.toFixed(2)} of $${args.dc.treeCostLedger.budgetUsd}). ` +
        `No further sub-agents can be spawned in this tree.`,
    };
  }
  const { dc, ctx, input, ownerId, runSeq, currentDepth, controller, mailbox, progress, sem, registry } = args;
  const spawned = await spawnDetachedSubagent({
    stateDir: dc.stateDir,
    spec: {
      version: 1,
      cwd: ctx.cwd,
      objective: input.objective!,
      agentType: input.agent_type,
      model: input.model,
      maxSteps: input.maxSteps,
      depth: currentDepth + 1,
      isolation: input.isolation === "worktree" ? "worktree" : "none",
      context: input.context === "fork" ? "fork" : "fresh",
      forkEvents: input.context === "fork" ? (dc.forkEvents?.() as never[] | undefined) : undefined,
      parentStaticPrefix: dc.parentStaticPrefix?.(),
      forkMaxTokens: input.fork_max_tokens,
      continueSessionId: input.continue_session_id,
      omitMemory: input.omit_memory ?? false,
      outputSchema: input.output_schema,
      ...(dc.endpoint ? { endpoint: dc.endpoint() } : {}),
      permissions: {
        mode: dc.permissionMode(),
        rules: dc.permissionRules,
        ...(dc.permissionRuleBuckets ? { ruleBuckets: dc.permissionRuleBuckets() } : {}),
      },
      sandbox: dc.sandboxSnapshot,
      deliveryRoots: dc.deliveryRoots(),
      scratchDir: dc.scratchDir,
      projectStateDir: dc.projectStateDir,
      artifactStoreDir: dc.artifactStoreDir,
      sessionId: ownerId,
      parentSessionId: ctx.sessionId ?? "unknown",
      ownerId,
      runSeq,
      timeoutMs: dc.timeoutMs,
      maxCostUSD: dc.maxCostUSD,
      ...(ctx.span ? { traceparent: formatTraceparent(ctx.span) } : {}),
    },
  });

  // Steer bridge: registry pushes into the in-memory lane; forward each item
  // to the child's mailbox file. Same ordering, single-threaded append.
  const origPush = mailbox.items.push.bind(mailbox.items);
  mailbox.items.push = (...items) => {
    for (const item of items) void spawned.steer(item.text);
    return origPush(...items);
  };

  // Interrupt bridge: abort means killing the child process group.
  const innerAbort = controller.abort.bind(controller);
  controller.abort = ((reason?: unknown) => {
    spawned.kill();
    return innerAbort(reason);
  }) as typeof controller.abort;

  // Live transcript bridging: a detached child appends events to its own jsonl
  // as they happen. Forwarding them incrementally keeps the parent's sub-agent
  // chip showing "running, N steps". Offset-tracked; the end-of-run replay
  // resumes where this stops — no dupes, no gaps.
  let replayOffset = 0;
  let bridging = true;
  const transcriptPath = dc.projectStateDir ? join(dc.projectStateDir, "subagents", `${ownerId}.jsonl`) : undefined;
  const bridgeNewEvents = async (): Promise<void> => {
    if (!transcriptPath) return;
    try {
      const text = await readFile(transcriptPath, "utf8");
      const lines = text.split("\n").filter(Boolean);
      for (; replayOffset < lines.length; replayOffset++) {
        if (!bridging) return;
        try {
          progress({ event: JSON.parse(lines[replayOffset]!) as Event });
        } catch {
          /* half-written trailing line — retried next tick at same offset */
          break;
        }
      }
    } catch {
      /* transcript may not exist yet — next tick retries */
    }
  };
  const bridgeTimer = transcriptPath ? setInterval(() => void bridgeNewEvents().catch(() => undefined), 1_500) : undefined;
  bridgeTimer?.unref?.();

  const done = sem
    .withPermit(() => spawned.done, {
      signal: controller.signal,
      timeoutMs: args.timeoutMs,
      onTimeout: () => controller.abort(),
    })
    .then(async (r) => {
      bridging = false;
      if (bridgeTimer) clearInterval(bridgeTimer);
      // Detail-view backfill: a detached child writes its transcript to
      // <projectStateDir>/subagents/<sessionId>.jsonl instead of streaming
      // live events like the in-process path. Forward the recorded events
      // before the terminal state so expanding the run shows what it did —
      // without this the detail view is always empty for detached runs.
      if (dc.projectStateDir) {
        try {
          const lines = (await readFile(join(dc.projectStateDir, "subagents", `${ownerId}.jsonl`), "utf8")).split("\n").filter(Boolean);
          for (let li = replayOffset; li < lines.length; li++) {
            progress({ event: JSON.parse(lines[li]!) as Event });
          }
        } catch {
          // Missing/partial transcript — the terminal state still lands.
        }
      }
      await Promise.resolve(
        progress({
          state: controller.signal.aborted ? "interrupted" : r.ok ? "ok" : "failed",
          summary: r.conclusion,
          steps: r.steps,
        }),
      ).catch(() => undefined);
      if (r.usage) {
        const usage = r.usage;
        await emitParentUsage(args.ctx.emitEvent, usage, {
          kind: "subagent",
          ...(args.ctx.toolCallId ? { parentToolCallId: args.ctx.toolCallId } : {}),
          subagentSessionId: ownerId,
          ...(args.input.model ? { model: args.input.model } : {}),
        });
        const usd = usage.costUSD ?? estimateCostUSD(args.input.model, usage) ?? 0;
        if (usd > 0) args.dc.treeCostLedger?.track(usd);
      }
      return r;
    })
    .catch((err) => {
      bridging = false;
      if (bridgeTimer) clearInterval(bridgeTimer);
      const msg = err instanceof Error ? err.message : String(err);
      progress({ state: "failed" });
      return { conclusion: msg, steps: 0, ok: false as const };
    });

  registry.register({
    sessionId: ownerId,
    objective: input.objective!,
    runSeq,
    controller,
    done,
    mailbox,
  });
  return {
    content:
      `Background sub-agent started (detached process).\n\n` +
      `session_id: ${ownerId}\nstatus: running\n\n` +
      `It runs independently; you will get a one-time completion summary when ` +
      `it finishes. Use task({ action: "list" }) to check, ` +
      `task({ action: "wait", session_id }) to block, or ` +
      `task({ action: "interrupt", session_id }) to stop it.`,
  };
}

/** Detached team dispatch: the whole orchestration becomes ONE child
 * process. The team is the atomic control unit — member-level steer and
 * per-member registry entries do not cross the process boundary, because
 * member-independent detach would orphan the merge step when the
 * orchestration dies. Interrupt reaches the entire tree through the process
 * group; the merged result lands in the same result-file contract. */
export async function dispatchDetachedTeam(args: {
  dc: DetachedContext;
  ctx: {
    cwd: string;
    sessionId?: string | undefined;
    span?: import("@codepilot/telemetry/telemetry.js").Span | undefined;
    emitEvent?: ((e: Event) => void | Promise<void>) | undefined;
    toolCallId?: string | undefined;
  };
  input: TaskInput & {
    team: TeamMemberInput[];
    merge_strategy?: "leader_summary" | "voting" | "concat" | undefined;
    shared_worktree?: boolean | undefined;
    team_isolation?: "per-member" | "shared" | "none" | undefined;
    team_board?: boolean | undefined;
  };
  teamId: string;
  runSeq: number;
  currentDepth: number;
  controller: AbortController;
  sem: {
    withPermit<T>(
      fn: () => Promise<T>,
      opts: {
        signal: AbortSignal;
        timeoutMs?: number | undefined;
        onTimeout?: (() => void) | undefined;
      },
    ): Promise<T>;
  };
  timeoutMs?: number | undefined;
  registry: BackgroundSubagentRegistry;
}): Promise<{ content: string }> {
  const { dc, ctx, input, teamId, runSeq, currentDepth, controller, sem, registry } = args;
  if (dc.treeCostLedger?.exceeded) {
    return {
      content:
        `Refused: the delegation tree has exhausted its shared cost budget ` +
        `($${dc.treeCostLedger.usd.toFixed(2)} of $${dc.treeCostLedger.budgetUsd}). ` +
        `No further sub-agents can be spawned in this tree.`,
    };
  }
  const spawned = await spawnDetachedSubagent({
    stateDir: dc.stateDir,
    spec: {
      version: 1,
      cwd: ctx.cwd,
      objective: input.objective!,
      depth: currentDepth + 1,
      isolation: "none",
      context: "fresh",
      omitMemory: false,
      permissions: {
        mode: dc.permissionMode(),
        rules: dc.permissionRules,
        ...(dc.permissionRuleBuckets ? { ruleBuckets: dc.permissionRuleBuckets() } : {}),
      },
      sandbox: dc.sandboxSnapshot,
      deliveryRoots: dc.deliveryRoots(),
      scratchDir: dc.scratchDir,
      projectStateDir: dc.projectStateDir,
      artifactStoreDir: dc.artifactStoreDir,
      sessionId: teamId,
      parentSessionId: ctx.sessionId ?? "unknown",
      ownerId: teamId,
      runSeq,
      timeoutMs: dc.timeoutMs,
      maxCostUSD: dc.maxCostUSD,
      ...(ctx.span ? { traceparent: formatTraceparent(ctx.span) } : {}),
      team: {
        members: input.team,
        merge_strategy: input.merge_strategy,
        shared_worktree: input.shared_worktree,
        isolation: input.team_isolation,
        team_board: input.team_board,
      },
    },
  });

  const innerAbort = controller.abort.bind(controller);
  controller.abort = ((reason?: unknown) => {
    spawned.kill();
    return innerAbort(reason);
  }) as typeof controller.abort;

  const done = sem
    .withPermit(() => spawned.done, {
      signal: controller.signal,
      timeoutMs: args.timeoutMs,
      onTimeout: () => controller.abort(),
    })
    .then(async (r) => {
      if (r.usage) {
        const usage = r.usage;
        await emitParentUsage(ctx.emitEvent, usage, {
          kind: "subagent",
          ...(ctx.toolCallId ? { parentToolCallId: ctx.toolCallId } : {}),
          subagentSessionId: teamId,
        });
        const usd = usage.costUSD ?? estimateCostUSD(undefined, usage) ?? 0;
        if (usd > 0) dc.treeCostLedger?.track(usd);
      }
      return r;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        conclusion: msg,
        steps: 0,
        ok: false as const,
        outcome: "failed",
      };
    });

  // Steer bridge: same file transport as single sub-agents. The child drains
  // its mailbox lane and broadcasts each steer into every live member's
  // in-process mailbox, so a team steer means the same thing on both backends.
  const mailbox: SubagentMailbox = { items: [] };
  const origPush = mailbox.items.push.bind(mailbox.items);
  mailbox.items.push = (...pushed) => {
    for (const item of pushed) void spawned.steer(item.text);
    return origPush(...pushed);
  };
  registry.register({
    sessionId: teamId,
    objective: input.objective!,
    runSeq,
    controller,
    done,
    mailbox,
  });
  return {
    content:
      `team dispatched in background as a detached process: ${teamId}\n` +
      `members run inside the team process as its internal fan-out — they do not register individually. ` +
      `Use action=wait on ${teamId} for the merged result, action=interrupt to stop the whole team, ` +
      `action=steer on ${teamId} to broadcast a course correction to all running members.`,
  };
}

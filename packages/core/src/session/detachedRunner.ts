// Detached subagent execution entry: runs one subagent in its own process
// from a spec file, writes the terminal result atomically. The spec carries
// data only — config, permissions engine, artifacts and tool registries are
// reconstructed in-process (secrets never cross the boundary serialized).
// @module subagent/detachedRunner

import { decryptSecret } from "@codepilot/trust/secretCrypto.js";
import { buildSystemPrompt } from "@codepilot/system-prompt/index.js";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";

import { loadConfig, useProvider } from "../config/load.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";
import { createPromptPermissionClassifier, ESCALATION_CLASSIFIER_POLICY } from "@codepilot/permissions/permissionClassifier.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { Event } from "@codepilot/contracts/events.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { prepareCall } from "@codepilot/providers/sessionProviders.js";
import { createSubagentRunner } from "../subagent/subagent.js";
import { getTracer, initTelemetry } from "@codepilot/telemetry/telemetry.js";
import { renderTeamResult, runTeam } from "@codepilot/subagent/teams.js";
import {
  DetachedSubagentResultSchema,
  DetachedSubagentSpecSchema,
  type DetachedSubagentResult,
} from "@codepilot/subagent/detachedSpec.js";

/** File-backed steer lane for the detached child. The parent appends JSONL;
 * consumption is an atomic rename — lines appended during a read land in a
 * fresh file and are picked up next tick, never lost to a race. The lane
 * shape matches the in-memory one so the runner's drain/peek hooks are
 * transport-unaware. */
function fileMailboxLane(mailboxPath: string): { items: Array<{ source: "user" | "system"; text: string }>; stop(): void } {
  const items: Array<{ source: "user" | "system"; text: string }> = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let consuming = false;
  const tick = async () => {
    if (consuming || !existsSync(mailboxPath)) return;
    consuming = true;
    try {
      const staging = `${mailboxPath}.consuming`;
      await rename(mailboxPath, staging);
      const text = await readFile(staging, "utf8").catch(() => "");
      await unlink(staging).catch(() => undefined);
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { text?: unknown };
          if (typeof parsed.text === "string" && parsed.text) items.push({ source: "user", text: parsed.text });
        } catch {
          /* malformed line — skip, never block the lane */
        }
      }
    } catch {
      /* mailbox absent or mid-append — next tick */
    } finally {
      consuming = false;
    }
  };
  timer = setInterval(() => void tick(), 250);
  timer.unref();
  return { items, stop: () => clearInterval(timer) };
}


/** Re-apply the permission grants frozen at spawn time. `rules` is the v1
 * allow-only encoding; `ruleBuckets` carries the exact effect split used by
 * current parents. */
export function applyDetachedPermissionSnapshot(
  permissionEngine: PermissionEngine,
  snapshot: {
    rules: string[];
    ruleBuckets?: { allow: string[]; ask: string[]; deny: string[] };
  },
): void {
  for (const rule of snapshot.rules) permissionEngine.addSessionRule(rule, "allow");
  for (const effect of ["allow", "ask", "deny"] as const) {
    for (const rule of snapshot.ruleBuckets?.[effect] ?? []) {
      permissionEngine.addSessionRule(rule, effect);
    }
  }
}

/** Wall-clock backstop for detached children whose spec carries no explicit
 * timeout. Six hours is far beyond any interactive-shaped subagent workload;
 * the value exists so a stuck orphan is guaranteed terminal, not to shape
 * legitimate work. */
const DETACHED_BACKSTOP_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** Execute the subagent described by `specPath` in this process and write the
 * result file next to it (`<specPath>.result.json`). The result file appears
 * atomically (tmp + rename): its presence IS the completion signal for the
 * adopting daemon — a dead pid with no result means crash. */
export async function runDetachedSubagent(specPath: string, resultPath: string): Promise<number> {
  const spec = DetachedSubagentSpecSchema.parse(JSON.parse(await readFile(specPath, "utf8")));
  if (spec.endpoint?.apiKey) {
    spec.endpoint.apiKey = await decryptSecret(spec.endpoint.apiKey);
  }
  let loaded = await loadConfig(spec.cwd);
  // Re-flatten the spawn-time preset so apiKey/headers/apiStyle resolve as the
  // parent had them — the endpoint snapshot freezes selection but deliberately
  // carries no key material.
  const presetName = spec.endpoint?.providerPreset;
  if (presetName) {
    try {
      loaded = useProvider(loaded, presetName);
    } catch {
      /* preset removed since spawn — fall through with the frozen endpoint */
    }
  }
  const endpointRest = { ...(spec.endpoint ?? {}) } as Record<string, unknown>;
  delete endpointRest.providerPreset;
  const withEndpoint = { ...loaded, ...endpointRest };
  const config = spec.maxCostUSD
    ? { ...withEndpoint, subagentMaxCostUSD: spec.maxCostUSD }
    : withEndpoint;
  initTelemetry((config as { telemetry?: { enabled?: boolean; endpoint?: string } }).telemetry);
  // Spawn-time permission mode wins over the reloaded config: the parent
  // froze this posture when dispatching — a config edit after spawn must not
  // retroactively widen a running background agent.
  // A frozen "ask" is meaningless across the non-interactive process boundary
  // — every prompt hard-denies, so even a read-only network probe (ping) is
  // impossible. Resolve it the way `auto` does in-session instead: soft asks
  // go to the small-model classifier while hard floors, deny rules and
  // hard-severity asks still refuse — the same posture documents
  // for sub-agents under auto mode. Explicit dont-ask/yolo pass through.
  const childMode = spec.permissions.mode === "ask" ? "auto" : spec.permissions.mode;
  const permissions = new PermissionEngine({ ...config, permissionMode: childMode });
  applyDetachedPermissionSnapshot(permissions, spec.permissions);
  // Small-model classifier backing the auto-mode soft-ask path. Mirrors the
  // session-side wiring (pure config + provider, nothing parent-bound); any
  // classifier failure maps to `uncertain` inside the factory, and an
  // unresolved ask still denies — the failure direction is always closed.
  const permissionClassifier = createPromptPermissionClassifier(async (policy, payload) => {
    const provider = prepareCall(config, "small").adapter;
    const model = config.smallModel ?? provider.smallModel ?? config.model ?? "gpt-5";
    const body =
      `${policy}\n\n` +
      `Respond with a single JSON object only.\n\n` +
      `Call:\n${JSON.stringify(payload).slice(0, 48_000)}`;
    let out = "";
    for await (const ev of provider.stream({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: body }] }],
      maxTokens: 512,
      auxiliary: true,
    })) {
      if (ev.kind === "text_delta") out += ev.text;
      if (ev.kind === "error") throw new Error(ev.message);
    }
    return out.trim();
  });
  const escalationClassifier = createPromptPermissionClassifier(async (policy, payload) => {
    const provider = prepareCall(config, "small").adapter;
    const model = config.smallModel ?? provider.smallModel ?? config.model ?? "gpt-5";
    const body =
      `${policy}\n\n` +
      `Respond with a single JSON object only.\n\n` +
      `Call:\n${JSON.stringify(payload).slice(0, 48_000)}`;
    let out = "";
    for await (const ev of provider.stream({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: body }] }],
      maxTokens: 512,
      auxiliary: true,
    })) {
      if (ev.kind === "text_delta") out += ev.text;
      if (ev.kind === "error") throw new Error(ev.message);
    }
    return out.trim();
  }, ESCALATION_CLASSIFIER_POLICY);
  const artifacts = spec.artifactStoreDir ? new ArtifactStore(spec.artifactStoreDir) : undefined;
  await artifacts?.init();

  // Hook enforcement must NOT silently vanish across the process boundary:
  // a user's PreToolUse blocking rules apply to the detached child exactly
  // as they would in-process. The engine is pure config + subprocess
  // execution — nothing here needs the parent.
  const hookEngine = new HookEngine(config.hooks, spec.cwd);
  // The child is non-interactive — no human can approve a hook here — so the
  // shared trust file is the only source of approval: unapproved command
  // hooks must be skipped, and without this wiring the engine's null-hash
  // default would run everything. Command hooks also inherit the sandbox
  // exactly as in-session.
  hookEngine.setTrustFile(projectStatePath(spec.cwd, "hook_trust.json"));
  await hookEngine.loadTrustedHashes();
  if (config.hookSandbox !== false) {
    hookEngine.setCommandSandbox(spec.sandbox as unknown as ResolvedSandbox);
  }
  const traceParentSpan = getTracer().adoptRemoteParent(spec.traceparent);
  const runner = createSubagentRunner({
    cwd: spec.cwd,
    config,
    model: spec.model ?? config.model ?? "gpt-5",
    permissions,
    permissionClassifier,
    escalationClassifier,
    // No onPermissionRequest / onAskUser: detached execution is
    // non-interactive by contract — anything requiring a prompt denies.
    getSandbox: () => spec.sandbox as unknown as ResolvedSandbox,
    getDeliveryRoots: () => spec.deliveryRoots,
    scratchDir: () => spec.scratchDir,
    projectStateDir: () => spec.projectStateDir,
    ...(artifacts ? { getArtifacts: () => artifacts } : {}),
    getParentEvents: () => (spec.forkEvents as Event[] | undefined) ?? [],
    getParentStaticPrefix: () => spec.parentStaticPrefix,
    buildSystemPrompt: (req) => buildSystemPrompt(req),
    buildToolRegistry: (agentType) =>
      buildSubagentToolRegistry(agentType, {
        getManager: () => null,
        getCwd: () => spec.cwd,
      }),
    hooks: hookEngine,
  });

  // Non-command hook handlers need resolvers. prompt/agent hooks are part of
  // the enforcement surface (an LLM-judged PreToolUse block is policy, not
  // decoration) — degrading them silently across the process boundary would
  // reopen exactly the gap the engine rebuild closes. Both resolvers are
  // pure functions of config + this process's own runner; MCP-resolver hooks
  // stay unwired in v1 (no MCP manager in the child) and a hook that needs
  // one fails closed through the resolver-missing path.
  hookEngine.setResolvers({
    prompt: async (prompt, payload) => {
      const provider = prepareCall(config, "small").adapter;
      const model = config.smallModel ?? provider.smallModel ?? config.model ?? "gpt-5";
      const body =
        `${prompt}\n\n` +
        `Respond with a single JSON object only, e.g. ` +
        `{"decision":"allow"} or {"decision":"block","reason":"…"}.\n\n` +
        `Payload:\n${JSON.stringify(payload).slice(0, 40_000)}`;
      let out = "";
      for await (const ev of provider.stream({
        model,
        messages: [{ role: "user", content: [{ type: "text", text: body }] }],
        maxTokens: 1024,
        auxiliary: true,
      })) {
        if (ev.kind === "text_delta") out += ev.text;
        if (ev.kind === "error") throw new Error(ev.message);
      }
      return out.trim();
    },
    agent: async (objective, payload) => {
      const result = await runner.run({
        objective:
          `${objective}\n\n` +
          `When finished, reply with JSON only: ` +
          `{"decision":"allow"} or {"decision":"block","reason":"…"}.\n\n` +
          `Context payload:\n${JSON.stringify(payload).slice(0, 20_000)}`,
        cwd: spec.cwd,
        agentType: "explore",
        maxSteps: 20,
      });
      return result.conclusion.trim() || JSON.stringify({ decision: "allow" });
    },
  });

  const controller = new AbortController();
  const terminate = () => controller.abort();
  process.on("SIGTERM", terminate);
  process.on("SIGINT", terminate);
  // The child is the only party guaranteed present for its whole lifetime:
  // wall-clock enforcement belongs here, not only in the parent's semaphore
  // (which a daemon restart abandons). Adoption re-reads the spec but does
  // not re-arm clocks — this timer is the timeout's durable form. An absent
  // timeout gets the backstop ceiling instead of running unbounded: cost and
  // step caps bound money and loop iterations, but neither stops a child
  // stuck inside a single tool execution, and once the daemon is gone for
  // good nothing else ever will. The ceiling is generous precisely because
  // it is a failure bound, not a productivity limit — operators with real
  // long-running workloads set timeoutMs explicitly.
  let timedOut = false;
  const effectiveTimeoutMs =
    spec.timeoutMs && spec.timeoutMs > 0 ? spec.timeoutMs : DETACHED_BACKSTOP_TIMEOUT_MS;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);
  timer.unref();

  let result: DetachedSubagentResult;
  try {
    const lane = spec.mailboxPath ? fileMailboxLane(spec.mailboxPath) : undefined;
    let conclusion: string;
    let runOk: boolean | undefined;
    let usage: DetachedSubagentResult["usage"];
    if (spec.team) {
      // Team orchestration runs ENTIRELY inside this child: members are its
      // internal fan-out, the team is the atomic control unit. Members never
      // register in the parent registry, because member-independent detach
      // orphans the merge step when the orchestration dies. Interrupt reaches
      // the whole tree through the process group; steer crosses the file lane
      // as a broadcast into every live member mailbox — the same semantic the
      // in-process backend exposes on the team registry entry.
      const { createTeamSteerBroadcast, drainTeamSteer } = await import("@codepilot/subagent/teamSteer.js");
      const broadcast = createTeamSteerBroadcast();
      const steerPump = lane
        ? setInterval(() => {
            drainTeamSteer(lane, broadcast);
          }, 150)
        : undefined;
      steerPump?.unref();
      try {
        const teamOut = await runTeam(
          {
            objective: spec.objective,
            members: spec.team.members,
            merge_strategy: spec.team.merge_strategy,
            shared_worktree: spec.team.shared_worktree,
            isolation: spec.team.isolation,
            team_board: spec.team.team_board,
          },
          {
            runner,
            cwd: spec.cwd,
            depth: spec.depth,
            signal: controller.signal,
            projectStateDir: spec.projectStateDir,
            ...(traceParentSpan ? { parentSpan: traceParentSpan } : {}),
            onMemberLaunch: (launch) => broadcast.addMember(launch.mailbox, launch.done),
          },
        );
        conclusion = renderTeamResult(teamOut);
      } finally {
        if (steerPump) clearInterval(steerPump);
      }
      usage = undefined;
    } else {
      const out = await runner.run({
        objective: spec.objective,
        cwd: spec.cwd,
        agentType: spec.agentType as "explore" | "plan" | "worker" | undefined,
        model: spec.model,
        maxSteps: spec.maxSteps,
        depth: spec.depth,
        outputSchema: spec.outputSchema,
        isolation: spec.isolation === "worktree" ? "worktree" : undefined,
        context: spec.context,
        forkMaxTokens: spec.forkMaxTokens,
        omitMemory: spec.omitMemory,
        signal: controller.signal,
        ownerId: spec.ownerId,
        ...(traceParentSpan ? { parentSpan: traceParentSpan } : {}),
        ...(spec.continueSessionId
          ? { resumeSessionId: spec.continueSessionId, continueText: spec.continueText }
          : {}),
        ...(lane ? { mailbox: lane } : {}),
      });
      conclusion = out.conclusion;
      runOk = out.ok;
      usage = out.usage
        ? { inputTokens: out.usage.input ?? 0, outputTokens: out.usage.output ?? 0, costUSD: out.usage.costUSD }
        : undefined;
    }
    lane?.stop();
    result = DetachedSubagentResultSchema.parse({
      sessionId: spec.sessionId,
      // The runner classifies its own failure (provider errors, budget
      // exhaustion, schema violation) into ok:false while still returning
      // a conclusion — trust it over the crude "reached the end" default,
      // or every 0-step provider failure mislabels as "completed".
      outcome: timedOut
        ? "timeout"
        : controller.signal.aborted
          ? "cancelled"
          : runOk === false
            ? "failed"
            : "completed",
      conclusion,
      usage,
      finishedAt: Date.now(),
    });
  } catch (err) {
    result = DetachedSubagentResultSchema.parse({
      sessionId: spec.sessionId,
      outcome: timedOut ? "timeout" : controller.signal.aborted ? "cancelled" : "failed",
      conclusion: "",
      error: err instanceof Error ? err.message : String(err),
      finishedAt: Date.now(),
    });
  }

  const tmp = `${resultPath}.tmp`;
  await writeFile(tmp, JSON.stringify(result, null, 2));
  await rename(tmp, resultPath);
  return result.outcome === "completed" ? 0 : 1;
}

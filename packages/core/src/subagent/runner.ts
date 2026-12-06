// Sub-agent runner: a thin wrapper around `runAgent` that runs with a fresh
// Sub-agent runner: a child agent with its own transcript and restricted tool
// set that returns only the final text. Built on the shared system prompt with
// an added scope-bounding block (focused worker, returns a structured conclusion).

import { randomUUID } from "node:crypto";
import { defaultAgentFactory, type AgentDeps, type AgentFactory, isTransientError } from "../agent/agent.js";
import { INTERRUPTED_RESULT, INTERRUPTED_SAFE_RESULT } from "../agent/agent-messages.js";
import { STREAM_INTERRUPTED_CALL } from "../agent/agent-resume.js";
import { buildForkPrefix } from "./forkSeed.js";
import { sumUsageFromEvents } from "./usage.js";
import { estimateCostUSD } from "../compaction/tokens.js";
import type { CodepilotConfig, Event, UsageInfo } from "../types.js";
import { effectiveReplayPolicy, ToolRegistry, type ToolReplayPolicy } from "../tools/types.js";
import { ArtifactStore } from "../tools/artifacts.js";
import { narrowSubagentTools } from "../tools/subagentTools.js";
import { PermissionEngine } from "../permissions/permissions.js";
import { buildProvider } from "../session/session-utils.js";
import { buildSystemPrompt } from "../systemPrompt/index.js";
import { type MemoryContents, readMemory, readProjectInstructions, summariseMemory } from "../memory/memory.js";
import { resolveSandbox, cloneSandbox, addWritableRoot } from "../sandbox/sandbox.js";
import type { SubagentRunner } from "../tools/task.js";
import { createWorktree, removeWorktree, snapshotWorktreeChanges, attachWorktree, type WorktreeSnapshotResult } from "../workspace/worktree.js";
import { projectStatePath } from "../paths/projectState.js";
import type { HookEngine } from "../hooks/hooks.js";
import { SubagentStore } from "./subagentStore.js";
import {
  assessSubagentOutcome,
  extractStructuredJson,
  structuredOutputBlock,
  STRUCTURED_OUTPUT_FOOTER,
} from "./outcome.js";
import {
  SUBAGENT_OBJECTIVE_FOOTER,
  SUBAGENT_PLAN_FOOTER,
} from "./prompts.js";

/**
 * Decide the PermissionEngine a sub-agent runs under: a fresh independent
 * engine when the custom agent declares its own permissionMode, there is no
 * parent, or config `subagentPermissions: "independent"`; "inherit" shares the
 * parent engine.
 */
/** Seal tool_use calls left unanswered by a failed attempt so a retry can
 * reuse the partial transcript without a provider "tool_use without
 * tool_result" rejection. Calls that had started are outcome-unknown and
 * require state inspection; calls that never started are safe to re-issue. */
export function sealUnansweredToolCallsDetailed(
  events: Event[],
  resolveReplayPolicy?: (toolName: string) => ToolReplayPolicy | undefined,
): { events: Event[]; added: Event[] } {
  const calls = new Map<string, string>();
  const answered = new Set<string>();
  const started = new Set<string>();
  for (const e of events) {
    if (e.type === "message" && e.role === "assistant") {
      for (const b of e.content) {
        if (b.type === "tool_use") calls.set(b.id, b.name);
      }
    } else if (e.type === "tool_result") {
      answered.add(e.toolCallId);
    } else if (e.type === "tool_started") {
      started.add(e.toolCallId);
    } else if (e.type === "tool_invocation" && e.parentToolCallId === undefined) {
      started.add(e.invocationId);
    }
  }
  if (calls.size === 0) return { events, added: [] };
  const missing = [...calls].filter(([id]) => !answered.has(id));
  if (missing.length === 0) return { events, added: [] };
  const added: Event[] = [];
  for (const [id, name] of missing) {
    const began = started.has(id);
    const replaySafe = began && resolveReplayPolicy?.(name) === "safe";
    added.push({
      type: "tool_result",
      toolCallId: id,
      name,
      content: began
        ? replaySafe
          ? INTERRUPTED_SAFE_RESULT
          : INTERRUPTED_RESULT
        : STREAM_INTERRUPTED_CALL,
      isError: true,
      error: began
        ? replaySafe
          ? { code: "interrupted", retryable: true, origin: "runtime" }
          : { code: "outcome_unknown", retryable: false, origin: "runtime" }
        : { code: "interrupted", retryable: true, origin: "runtime" },
    });
  }
  return { events: [...events, ...added], added };
}

export function sealUnansweredToolCalls(events: Event[]): Event[] {
  return sealUnansweredToolCallsDetailed(events).events;
}

export function resolveSubagentPermissions(args: {
  parent?: PermissionEngine;
  customPermissionMode?: import("../types.js").PermissionMode;
  policy?: "inherit" | "independent";
  autoApprove?: string[];
}): PermissionEngine {
  const { parent, customPermissionMode, policy, autoApprove } = args;
  if (customPermissionMode || !parent || policy === "independent") {
    return new PermissionEngine({
      permissionMode: clampModeToParent(customPermissionMode ?? "auto-edit", parent),
      autoApprove,
    });
  }
  return parent;
}

// How much each mode runs unattended. A fresh sub-agent engine is clamped to
// the parent's rank so declaring independence never widens what may run
// without asking: "dont-ask" auto-denies (never prompts), "ask" prompts,
// "auto-edit" auto-approves edits, "auto" lets a classifier approve more,
// "yolo" approves everything.
const MODE_RANK: Record<import("../types.js").PermissionMode, number> = {
  "dont-ask": 0,
  ask: 1,
  "auto-edit": 2,
  auto: 3,
  yolo: 4,
};

function clampModeToParent(
  mode: import("../types.js").PermissionMode,
  parent?: PermissionEngine,
): import("../types.js").PermissionMode {
  if (!parent) return mode;
  const parentMode = parent.getMode();
  return MODE_RANK[mode] <= MODE_RANK[parentMode] ? mode : parentMode;
}

/**
 * Re-anchor a worktree sub-agent's sandbox and delivery roots to the worktree
 * path (it lives outside the parent cwd). The sandbox is CLONED so the parent's
 * policy is never widened; the worktree is prepended to delivery roots.
 */
export function resolveWorktreeRoots(args: {
  worktreePath: string;
  baseSandbox: import("../sandbox/sandbox.js").ResolvedSandbox;
  parentDeliveryRoots: readonly string[];
}): { sandbox: import("../sandbox/sandbox.js").ResolvedSandbox; deliveryRoots: string[] } {
  const { worktreePath, baseSandbox, parentDeliveryRoots } = args;
  const sandbox = cloneSandbox(baseSandbox);
  addWritableRoot(sandbox, worktreePath);
  const deliveryRoots = parentDeliveryRoots.includes(worktreePath)
    ? [...parentDeliveryRoots]
    : [worktreePath, ...parentDeliveryRoots];
  return { sandbox, deliveryRoots };
}

export interface SubagentFactoryOptions {
  cwd: string;
  config: CodepilotConfig;
  model: string;
 /** Live view of the parent's endpoint. The parent can switch provider /
 * model after the runner is built; sub-agents must follow it. */
  getEndpoint?: () => { config: CodepilotConfig; model: string };
 /** The parent's permission engine and prompt channel. Sub-agent tool calls
 * are judged by the parent's mode and rules and ask the parent's user, so
 * dispatching a sub-agent never widens what may run unattended. */
  permissions?: PermissionEngine;
  onPermissionRequest?: AgentDeps["onPermissionRequest"];
 /** Parent's structured question channel (tool asks / permission follow-ups).
  * Turn-budget extension is not user-asked — the parent resumes via
  * continue_session_id when more work is needed. */
  onAskUser?: AgentDeps["onAskUser"];
 /** Live parent sandbox (so expand-dir grants apply to sub-agents too). */
  getSandbox?: () => import("../sandbox/sandbox.js").ResolvedSandbox;
  expandSandboxWritable?: AgentDeps["expandSandboxWritable"];
 /** Inherit parent's delivery roots / scratch so worker writes stay on-task. */
  getDeliveryRoots?: () => string[];
  addDeliveryRoot?: AgentDeps["addDeliveryRoot"];
  scratchDir?: () => string | undefined;
  projectStateDir?: () => string | undefined;
 /** Parent session artifact store. When set, sub-agents (including worktree
  * isolation) write/read the same content-addressed store so `art_*` refs in
  * the conclusion remain readable by the parent. */
  getArtifacts?: () => ArtifactStore;
 /** Snapshot of the parent's model-visible events, used to seed a `context:
  * "fork"` sub-agent (trimmed + prepended before the objective). Omitted means
  * forking is unavailable; the sub-agent runs fresh. */
  getParentEvents?: () => Event[];
 /** Build the tool registry for the given agent type. */
  buildToolRegistry: (agentType?: "explore" | "plan" | "worker") => ToolRegistry;
  /** Parent hook engine (SubagentStart / SubagentStop / WorktreeCreate). */
  hooks?: HookEngine;
 /**
 * Optional resolver for custom agents (`.codepilot/agents/*.md`). Called for
 * an `agentType` that isn't a built-in; returns undefined for unknown names
 * (runner falls back to "explore").
 */
  resolveCustomAgent?: (name: string) => Promise<import("../skills/customAgents.js").CustomAgent | undefined>;
  /** Post-write formatting + diagnostics, shared with the parent session. */
  postWrite?: AgentDeps["postWrite"];
  /** Kernel-internal loop factory; undefined keeps the byte-identical default. */
  agentFactory?: AgentFactory;
}

export function createSubagentRunner(
  factoryOpts: SubagentFactoryOptions
): SubagentRunner {
  return {
    async run({ objective, cwd, agentType, tools, model, maxSteps, onEvent, onLiveEvent, depth, outputSchema, isolation, resumeSessionId, continueText, ownerId, sharedWorktreePath, context, forkMaxTokens, omitMemory, signal, mailbox }) {
      const live = factoryOpts.getEndpoint?.();
      const opts: SubagentFactoryOptions = live
        ? { ...factoryOpts, config: live.config, model: live.model }
        : factoryOpts;
 // Resolve a custom agent definition when the type isn't a built-in.
      const isBuiltin =
        agentType === "explore" ||
        agentType === "plan" ||
        agentType === "worker" ||
        agentType === undefined;
      const custom = !isBuiltin && opts.resolveCustomAgent
        ? await opts.resolveCustomAgent(agentType!).catch(() => undefined)
        : undefined;
 // The requested built-in type, before it is collapsed to a tool surface.
 // "plan" shares explore's read-only surface but gets its own role/footer.
      const isPlan = agentType === "plan" && !custom;
 // Effective type: custom agents use "worker" as the base tool surface
 // (so their frontmatter `tools` allowlist can narrow it); unknown
 // custom names fall back to "explore". "plan" maps to the read-only surface.
      const effectiveType: "explore" | "worker" = custom ? "worker" : (agentType === "worker" ? "worker" : "explore");
      const agent = (opts.agentFactory ?? defaultAgentFactory)();
      const effectiveModel =
        pickServedModel(opts, model) ??
        pickServedModel(opts, custom?.model) ??
        pickServedModel(opts, opts.config.smallModel) ??
        opts.model;
      // Unset = unlimited (doom-loop / cancel / timeout still apply). Only cap
      // when the parent `task` call or custom-agent frontmatter sets a value.
      // Default turn budget so explore/worker cannot run unbounded.
      const DEFAULT_SUBAGENT_MAX_STEPS = 40;
      const effectiveMaxSteps = maxSteps ?? custom?.maxTurns ?? DEFAULT_SUBAGENT_MAX_STEPS;

 // Filesystem isolation: when `isolation === "worktree"`, run the sub-agent
 // in a linked git worktree on a fresh branch. Falls back to the parent cwd
 // if git is unavailable — best-effort, never a hard requirement.
      // Unique owner id so `write_stdin` refuses cross-agent writes (critical
      // when worktree isolation falls back to a shared cwd). Prefer the
      // `task`-assigned id; a resume reuses the prior; otherwise mint one.
      const subagentOwnerId = ownerId ?? resumeSessionId ?? `sub_${randomUUID()}`;
      const isResume = Boolean(resumeSessionId);
      let worktreeHandle: import("../workspace/worktree.js").WorktreeHandle | null = null;
      let worktreeSnapshot: WorktreeSnapshotResult | undefined;
      let effectiveCwd = cwd;
      let isolationNote = "";
      let isolationFellBack = false;
      // When worktree isolation succeeds, the sub-agent's cwd moves outside the
      // parent cwd, so its sandbox/delivery roots must be re-anchored there
      // explicitly (the parent's roots don't cover it). Undefined unless a
      // worktree is actually created.
      let worktreeSandbox: import("../sandbox/sandbox.js").ResolvedSandbox | undefined;
      let worktreeDeliveryRoots: string[] | undefined;
      // Durable transcript store: persists this sub-agent's replayable events
      // (so it can be CONTINUED) and a small meta sidecar (e.g. which worktree it
      // ran in, so a continue re-attaches to that checkout).
      const stateDir = opts.projectStateDir?.();
      const store = stateDir ? new SubagentStore(stateDir) : null;
      // A worktree we re-attached to on a continue; its working tree must NOT be
      // torn down in the finally block (we want to continue in it again).
      let reusedWorktree = false;
      if (isolation === "worktree") {
        // On a continue, try to re-attach to the sub-agent's prior worktree so it
        // resumes on its own branch (with earlier commits) rather than branching
        // from a fresh HEAD. Falls through to a fresh worktree if unavailable.
        let reattached = false;
        if (isResume && store) {
          const meta = await store.loadMeta(subagentOwnerId);
          if (meta.worktree) {
            const att = await attachWorktree(meta.worktree);
            if (att.ok) {
              worktreeHandle = att.worktree;
              effectiveCwd = att.worktree.path;
              reusedWorktree = att.reused;
              reattached = true;
              const reanchored = resolveWorktreeRoots({
                worktreePath: effectiveCwd,
                baseSandbox: opts.getSandbox?.() ?? resolveSandbox(opts.config.sandbox, cwd),
                parentDeliveryRoots: opts.getDeliveryRoots?.() ?? [],
              });
              worktreeSandbox = reanchored.sandbox;
              worktreeDeliveryRoots = reanchored.deliveryRoots;
              isolationNote =
                `\n\n[worktree isolation] You are continuing in your prior git worktree.\n` +
                `  path: ${att.worktree.path}\n  branch: ${att.worktree.branch}\n` +
                `  base: ${att.worktree.baseRef}\n` +
                `Your earlier changes on this branch are present. Edits land in this isolated ` +
                `checkout and do NOT affect the parent's working tree. Before cleanup the harness ` +
                `snapshots remaining uncommitted work onto this branch; do not commit solely to preserve it.`;
            }
          }
        }
        if (!reattached) {
          const wt = await createWorktree({
            cwd,
            label: custom?.name ?? agentType ?? "subagent",
          });
          if (wt.ok) {
            worktreeHandle = wt.worktree;
            effectiveCwd = wt.worktree.path;
            if (opts.hooks?.hasHooks("WorktreeCreate")) {
              await opts.hooks
                .runWorktreeCreate({
                  path: wt.worktree.path,
                  branch: wt.worktree.branch,
                  baseRef: wt.worktree.baseRef,
                  repoRoot: wt.worktree.repoRoot,
                  label: custom?.name ?? agentType ?? "subagent",
                })
                .catch(() => undefined);
            }
            const reanchored = resolveWorktreeRoots({
              worktreePath: effectiveCwd,
              baseSandbox: opts.getSandbox?.() ?? resolveSandbox(opts.config.sandbox, cwd),
              parentDeliveryRoots: opts.getDeliveryRoots?.() ?? [],
            });
            worktreeSandbox = reanchored.sandbox;
            worktreeDeliveryRoots = reanchored.deliveryRoots;
            isolationNote =
              `\n\n[worktree isolation] You are running in a linked git worktree.\n` +
              `  path: ${wt.worktree.path}\n  branch: ${wt.worktree.branch}\n` +
              `  base: ${wt.worktree.baseRef}\n` +
              `Your edits land in this isolated checkout and do NOT affect the parent's working tree. ` +
              `The worktree is removed automatically when you finish; before removal the harness snapshots ` +
              `remaining uncommitted work onto the branch for the parent to review or merge. Do not commit solely to preserve your work.`;
          } else {
 // Fall back to the parent cwd. Surface the reason prominently — a parallel
 // fan-out that silently got no isolation can have two workers writing the
 // SAME files in the parent tree.
            isolationFellBack = true;
            isolationNote =
              `\n\n⚠️ [worktree isolation UNAVAILABLE] requested isolation could not be set up ` +
              `(${wt.reason} — ${wt.message}). You are running directly in the parent's working ` +
              `tree (${cwd}). If other sub-agents are running in parallel, DO NOT assume your ` +
              `file writes are isolated — coordinate or avoid editing the same files, and report ` +
              `exactly which files you changed in your conclusion.`;
          }
        }
        // Record the worktree so a later continue can re-attach to it.
        if (worktreeHandle && store) {
          await store.saveMeta(subagentOwnerId, {
            worktree: {
              path: worktreeHandle.path,
              branch: worktreeHandle.branch,
              baseRef: worktreeHandle.baseRef,
              ...(worktreeHandle.baseSha ? { baseSha: worktreeHandle.baseSha } : {}),
              repoRoot: worktreeHandle.repoRoot,
            },
          });
        }
      }

      // A shared worktree supplied by the caller (team `shared_worktree`): run
      // inside it, re-anchoring sandbox/delivery roots (same as the
      // `isolation: "worktree"` path). Skipped when the isolation path already
      // created a worktree.
      if (!worktreeHandle && sharedWorktreePath && sharedWorktreePath.trim().length > 0) {
        effectiveCwd = sharedWorktreePath;
        const reanchored = resolveWorktreeRoots({
          worktreePath: effectiveCwd,
          baseSandbox: opts.getSandbox?.() ?? resolveSandbox(opts.config.sandbox, cwd),
          parentDeliveryRoots: opts.getDeliveryRoots?.() ?? [],
        });
        worktreeSandbox = reanchored.sandbox;
        worktreeDeliveryRoots = reanchored.deliveryRoots;
        isolationNote =
          `\n\n[shared team worktree] You are running in a git worktree shared with other team members.\n` +
          `  path: ${sharedWorktreePath}\n` +
          `Edits here do NOT affect the parent's working tree, but they are visible to teammates; avoid overwriting files outside your assignment. ` +
          `When the team finishes, the harness snapshots remaining uncommitted work onto the team branch before removing the checkout.`;
      }

      try {
      let toolRegistry = opts.buildToolRegistry(effectiveType);
 // Custom agent tool allowlist / denylist.
      if (custom?.tools && custom.tools.length > 0) {
        const filtered = new ToolRegistry();
        for (const n of custom.tools) {
          const t = toolRegistry.get(n);
          if (t) filtered.register(t);
        }
        toolRegistry = filtered;
      }
      if (custom?.disallowedTools && custom.disallowedTools.length > 0) {
        const filtered = new ToolRegistry();
        const deny = new Set(custom.disallowedTools);
        for (const t of toolRegistry.all()) {
          if (!deny.has(t.name)) filtered.register(t);
        }
        toolRegistry = filtered;
      }
 // Optional restriction by tool name (from the `task` call). Pool-out names
      // are dropped (not thrown) so a parent model that lists `bash` on explore
      // still runs with the in-pool subset instead of failing the whole fan-out.
      const narrowed = narrowSubagentTools(toolRegistry, tools);
      const restricted = narrowed.registry;
      const droppedTools = narrowed.dropped;
      // Prefer the parent's store so worktree sub-agents' art_* refs stay
      // readable after the child ends. Fall back to a cwd-local store when the
      // host did not wire one (tests / standalone runners).
      const artifacts =
        opts.getArtifacts?.() ??
        new ArtifactStore(joinCodepilot(effectiveCwd, "artifacts"));
      await artifacts.init();
      const permissions = resolveSubagentPermissions({
        parent: opts.permissions,
        customPermissionMode: custom?.permissionMode,
        policy: opts.config.subagentPermissions,
        autoApprove: opts.config.autoApprove,
      });
 // Memory is read from the parent cwd — a worktree sub-agent should
 // still see project/user memory, but it writes artifacts into its own
 // isolated checkout. A `plan` sub-agent (or any caller passing omitMemory)
 // runs without the memory index so it reasons only from the objective and
 // what it reads.
      const memory: MemoryContents =
        omitMemory || isPlan ? {} : summariseMemory(await readMemory(cwd));
      // Workers that can mutate files need the repo's rules (test commands,
      // conventions). Explore/plan stay lean. A tools-narrowed worker with no
      // file mutators (e.g. bash-only network probes) skips AGENTS.md: don't
      // pay ~7k project instructions when the tool surface cannot use them.
      // Full worker pool still injects.
      const FILE_MUTATORS = ["edit_file", "write_file", "apply_patch", "notebook_edit"] as const;
      const canMutateFiles = FILE_MUTATORS.some((n) => restricted.get(n) !== undefined);
      if (!omitMemory && !isPlan && effectiveType === "worker" && canMutateFiles) {
        const instructions = await readProjectInstructions(cwd, {
          walkToHome: opts.config.memory?.walkToHome === true,
          maxBytes: opts.config.memory?.instructionsMaxBytes,
        });
        if (instructions) memory.instructions = instructions;
      }
// Specialist roles get their own short templates instead of the parent block
// assembler. buildSystemPrompt({ subagent: true }) delegates to them.
      const subagentProfile = isPlan
        ? "plan"
        : effectiveType === "worker" || custom
          ? "worker"
          : "explore";
      const sys = await buildSystemPrompt({
        cwd: effectiveCwd,
        memory,
        toolNames: restricted.names(),
        sessionNotes: isolationNote || undefined,
        model: effectiveModel ?? opts.model,
        provider: opts.config.provider ?? "anthropic",
        mode: "agent",
        permissionMode: custom?.permissionMode ?? "auto-edit",
        subagent: true,
        subagentProfile,
        subagentCustomBody: custom?.body,
        subagentRoleAddon: outputSchema
          ? structuredOutputBlock(outputSchema)
          : undefined,
        scratchDir: opts.scratchDir?.(),
        projectStateDir: opts.projectStateDir?.(),
        deliveryRoots: opts.getDeliveryRoots?.() ?? [],
      });

      // Load a prior transcript when continuing an existing sub-agent. A
      // crash can leave a started tool unanswered; seal it before the new
      // follow-up is admitted so the durable log and the provider transcript
      // carry the same structured outcome evidence.
      const rawPriorEvents: Event[] = isResume && store ? await store.load(subagentOwnerId) : [];
      const replayPolicyFor = (toolName: string): ToolReplayPolicy =>
        effectiveReplayPolicy(restricted.get(toolName));
      const sealedPrior = sealUnansweredToolCallsDetailed(rawPriorEvents, replayPolicyFor);
      if (store && sealedPrior.added.length > 0) {
        await store.appendAll(subagentOwnerId, sealedPrior.added);
      }
      const priorEvents = sealedPrior.events;
      const resuming = isResume && priorEvents.length > 0;

      const userMessageId = `msg_${randomUUID()}`;
      const footer = outputSchema
        ? STRUCTURED_OUTPUT_FOOTER
        : isPlan
          ? SUBAGENT_PLAN_FOOTER
          : SUBAGENT_OBJECTIVE_FOOTER;
      // A resumed sub-agent already knows its role and prior context: send the
      // bare follow-up (no task/footer preamble). A fresh run gets the task text
      // + conclusion-format footer (no "OBJECTIVE:" label — the system prompt
      // already names the task conceptually).
      const initialText = resuming
        ? (continueText ?? objective)
        : `${objective}\n\n${footer}`;
      const initial: Event = {
        type: "message",
        id: userMessageId,
        role: "user",
        content: [{ type: "text", text: initialText }],
      };
      // Input admission is write-ahead: when a durable store exists, the
      // objective/follow-up must survive before provider sampling or any tool
      // side effect begins. No store means this is an embedded non-continuable
      // runner, so there is no durability contract to enforce.
      if (store) await store.append(subagentOwnerId, initial);
            // Live UI gets the task text only: the model prompt and the transcript
            // chrome are separate strings.
      // The conclusion/Blocker footer is model instruction — showing it in the
      // nested transcript as a raw user bubble confuses users and is not markdown.
      // `userAlreadyEmitted: true` still keeps the full footer on the model path.
      try {
        const uiText = resuming ? initialText : objective;
        onLiveEvent?.(
          uiText === initialText
            ? initial
            : {
                ...initial,
                content: [{ type: "text", text: uiText }],
              },
        );
      } catch {
        /* a UI listener must not break the run */
      }

      const forkPrefix = context === "fork" && !resuming
        ? buildForkPrefix(opts.getParentEvents, forkMaxTokens)
        : [];

      // Provider construction stays behind input admission: a missing or
      // rewritten endpoint must fail the run after the accepted objective is
      // already recoverable, never erase that acceptance evidence.
      const provider = buildProvider({
        ...opts.config,
        model: effectiveModel ?? opts.config.model,
        smallModel: effectiveModel ?? opts.config.smallModel ?? opts.config.model,
      });

 // Sub-agent retry: the whole sub-agent run is retried in place for
 // transient failures only (rate limit, dropped socket, gateway 5xx),
 // with exponential backoff. Deterministic failures (bad schema,
 // genuine blocker) are returned on the first attempt — retrying them
 // would just burn tokens.
      const maxSubAttempts = Math.max(1, opts.config.turnRetries ?? 2);
      // Cost ceiling for the whole run (retries included): the loop aborts at
      // the next checkpoint once cumulative spend crosses the budget. Uses
      // provider-reported costUSD when present, per-event pricing estimation
      // otherwise; unpriced models make enforcement a no-op rather than a guess.
      const costBudget =
        typeof opts.config.subagentMaxCostUSD === "number" && opts.config.subagentMaxCostUSD > 0
          ? opts.config.subagentMaxCostUSD
          : undefined;
      const runAbort = new AbortController();
      const forwardExternalAbort = (): void => runAbort.abort();
      if (signal) {
        if (signal.aborted) runAbort.abort();
        else signal.addEventListener("abort", forwardExternalAbort, { once: true });
      }
      const costSpent = { usd: 0, input: 0, output: 0 };
      let budgetExceeded = false;
      const trackUsageCost = (u: { input: number; output: number; cacheRead?: number; cacheWrite?: number; costUSD?: number }): void => {
        costSpent.input += u.input;
        costSpent.output += u.output;
        costSpent.usd += u.costUSD ?? estimateCostUSD(effectiveModel ?? opts.config.smallModel ?? opts.model, u) ?? 0;
        if (costBudget !== undefined && costSpent.usd >= costBudget && !budgetExceeded) {
          budgetExceeded = true;
          runAbort.abort();
        }
      };
      let events: Event[] = [];
      const degenerationEnabled = opts.config.degeneration?.enabled !== false;
      let outcome = assessSubagentOutcome(events, { degenerationEnabled });
      let reachedTurnBudget = false;
      const makeDeps = (maxTurns: number): AgentDeps => ({
        provider,
        tools: restricted,
        artifacts,
        permissions,
        // A user's PreToolUse blocking rules are security policy, not session
        // decoration: they must bind inside sub-agents exactly as in the main
        // session. Omitting them here silently exempted every delegated tool
        // call from configured enforcement.
        hooks: opts.hooks,
        drainSteering: mailbox ? () => mailbox.items.splice(0) : undefined,
        peekSteering: mailbox ? () => mailbox.items.length > 0 : undefined,
        config: { ...opts.config, model: effectiveModel ?? opts.config.smallModel },
        cwd: effectiveCwd,
        sessionId: subagentOwnerId,
        // Same affinity key the parent session sets — without it, OpenAI /
        // CCR-compatible providers keep cache_read=0 across the child's own
        // multi-turn requests even when the system+tools prefix is stable.
        promptCacheKey: subagentOwnerId,
        systemPrompt: sys,
        // 0 = unlimited; must set explicitly so parent config.maxTurns is not inherited.
        maxTurns,
        isSubagent: true,
        // Wind-down / stall locks pick Findings vs Plan section headers from this.
        subagentProfile,
        // Abort wire for the run: external interruption and the cost ceiling
        // share one signal, honoured at every agent-loop checkpoint.
        signal: runAbort.signal,
        ...(costBudget !== undefined ? { onUsage: trackUsageCost } : {}),
        // When a structured result is requested on an OpenAI-dialect provider,
        // additionally constrain output with native json_schema. The prompt+parse
        // path still runs, so this is a strict upgrade (native where available,
        // prompt-only elsewhere).
        responseFormat:
          outputSchema && provider.name === "openai"
            ? { name: "subagent_result", schema: outputSchema, strict: false }
            : undefined,
        sandbox: worktreeSandbox ?? opts.getSandbox?.() ?? resolveSandbox(opts.config.sandbox, effectiveCwd),
        expandSandboxWritable: opts.expandSandboxWritable,
        deliveryRoots: worktreeDeliveryRoots ?? opts.getDeliveryRoots?.() ?? [effectiveCwd],
        addDeliveryRoot: opts.addDeliveryRoot,
        scratchDir: opts.scratchDir?.(),
        projectStateDir: opts.projectStateDir?.(),
        // `depth` is already this sub-agent's own nesting level (caller incremented it;
        // direct runner.run() callers without depth default to level 1).
        subagentDepth: depth ?? 1,
        onEvent: async (e) => {
          // The agent loop awaits this hook before dispatching started tools.
          // Persist first: write-ahead failure must close the execution gate
          // instead of letting side effects continue without recovery evidence.
          if (store) await store.append(subagentOwnerId, e);
          if (e.type !== "activity") events.push(e);
          try { onLiveEvent?.(e); } catch { /* a UI listener must not break the run */ }
        },
        onPermissionRequest: opts.onPermissionRequest,
        onAskUser: opts.onAskUser,
        postWrite: opts.postWrite,
      });

      const hookAgentType = custom?.name ?? agentType ?? "explore";
      if (opts.hooks?.hasHooks("SubagentStart")) {
        await opts.hooks
          .runSubagentStart(hookAgentType, {
            objective,
            cwd: effectiveCwd,
            parent_cwd: cwd,
            depth: depth ?? 1,
            isolation: isolation ?? "none",
            session_id: subagentOwnerId,
            resumed: isResume,
          })
          .catch(() => undefined);
      }
      if (effectiveCwd !== cwd && opts.hooks?.hasHooks("CwdChanged")) {
        await opts.hooks
          .runCwdChanged({
            previous: cwd,
            next: effectiveCwd,
            reason: worktreeHandle ? "worktree" : "shared_worktree",
          })
          .catch(() => undefined);
      }

      const baseHistory = resuming
        ? [...priorEvents, initial]
        : forkPrefix.length > 0
          ? [...forkPrefix, initial]
          : [initial];
      let carried: Event[] = [];
      for (let attempt = 0; attempt < maxSubAttempts; attempt++) {
        // First attempt starts clean; a transient retry carries the previous
        // attempt's partial transcript (with unanswered tool_use sealed) so a
        // 40-step run that hits one 429 does not pay for all 40 again.
        events = [];
        reachedTurnBudget = false;
        let threw: Error | null = null;
        try {
 // Prepend the initial event as history and set userAlreadyEmitted so
 // runAgent does not append a second copy of the same user text (bare
 // objective). When continuing, seed prior transcript the same way.
          const run = await agent.run(
            {
              history: attempt === 0 ? baseHistory : [...baseHistory, ...carried],
              userText: initialText,
              userAlreadyEmitted: true,
            },
            makeDeps(effectiveMaxSteps ?? 0),
          );
          reachedTurnBudget = run.reachedTurnBudget === true;
        } catch (err) {
          threw = err as Error;
        }
        outcome = threw
          ? { ok: false, steps: 0, conclusion: `### Blocker\nSub-agent run threw: ${threw.message}` }
          : assessSubagentOutcome(events, { degenerationEnabled });

        const lastAttempt = attempt === maxSubAttempts - 1;
        const failureText = threw ? threw.message : outcome.conclusion;
 // Retry only transient failures, and only if we have attempts left. An
        // external abort is terminal even though "aborted" also matches the
        // provider-transient heuristic: retrying after cancellation risks
        // repeating side effects and delays worktree/audit cleanup.
        if (outcome.ok || lastAttempt || runAbort.signal.aborted || !isTransientError(failureText)) break;
        const sealedAttempt = sealUnansweredToolCallsDetailed(events, replayPolicyFor);
        carried = sealedAttempt.events;
        if (store && sealedAttempt.added.length > 0) {
          await store.appendAll(subagentOwnerId, sealedAttempt.added);
        }
        const delayMs = Math.min(8000, 1500 * 2 ** attempt);
        let retryCancelled = false;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, delayMs);
          const onAbort = (): void => {
            retryCancelled = true;
            clearTimeout(timer);
            runAbort.signal.removeEventListener("abort", onAbort);
            resolve();
          };
          if (runAbort.signal.aborted) onAbort();
          else runAbort.signal.addEventListener("abort", onAbort, { once: true });
        });
        if (retryCancelled || runAbort.signal.aborted) break;
      }

 // Replay the adopted attempt's events to the external listener so the
 // host sees exactly one clean run (failed attempts are not forwarded).
      if (onEvent) for (const e of events) onEvent(e);

      let finalText = outcome.conclusion;
 // When a structured output was requested, extract + validate the JSON
 // so the parent receives a clean fenced block (or a clear error).
 // Skip schema validation on hard failures — the blocker text is not JSON.
      if (outputSchema && outcome.ok) {
        const parsed = extractStructuredJson(finalText);
        if (parsed.ok) {
          finalText = "```json\n" + JSON.stringify(parsed.value, null, 2) + "\n```";
        } else {
          finalText =
            `(sub-agent did not return valid JSON matching the schema: ${parsed.error})\n\n` +
            `Raw conclusion:\n${finalText}`;
          outcome = { ...outcome, ok: false, conclusion: finalText };
        }
      }
 // SubagentStop: can block like Stop; continue the sub-agent with feedback.
      const stopType = custom?.name ?? (isPlan ? "plan" : effectiveType);
      const stopCap =
        typeof opts.config.stopHookBlockCap === "number" && opts.config.stopHookBlockCap >= 0
          ? opts.config.stopHookBlockCap
          : 8;
      let stopContinueCount = 0;
      let stopHookActive = false;
      while (opts.hooks && outcome.ok) {
        const stopResult = await opts.hooks
          .runSubagentStop(stopType, finalText, {
            stop_hook_active: stopHookActive,
            stop_continue_count: stopContinueCount,
            stop_continue_cap: stopCap,
          })
          .catch(() => ({ action: "allow" as const, warnings: [] as string[] }));

        if (stopResult.action !== "block") break;

        if (stopContinueCount >= stopCap) {
          finalText +=
            `\n\n[SubagentStop kept blocking after ${stopCap} continue(s); returning as-is.]`;
          break;
        }

        stopContinueCount += 1;
        stopHookActive = true;
        const reason =
          stopResult.reason?.trim() ||
          "SubagentStop blocked ending without a reason.";
        const continueText =
          `<subagent_stop_continue count="${stopContinueCount}" cap="${stopCap}">\n` +
          `${reason}\n` +
          `Address this feedback and produce an updated conclusion.\n` +
          `</subagent_stop_continue>`;

        try {
          await agent.run(
            { history: events.slice(), userText: continueText },
            makeDeps(effectiveMaxSteps ?? 0),
          );
        } catch (err) {
          outcome = {
            ok: false,
            steps: outcome.steps,
            conclusion: `### Blocker\nSub-agent continue threw: ${(err as Error).message}`,
          };
          finalText = outcome.conclusion;
          break;
        }
        outcome = assessSubagentOutcome(events, {
          degenerationEnabled: opts.config.degeneration?.enabled !== false,
        });
        finalText = outcome.conclusion;
        if (outputSchema && outcome.ok) {
          const parsed = extractStructuredJson(finalText);
          if (parsed.ok) {
            finalText = "```json\n" + JSON.stringify(parsed.value, null, 2) + "\n```";
          }
        }
      }
      // Snapshot and annotate worktree results only after SubagentStop
      // continuations finish: those continuations can still edit files.
      if (worktreeHandle) {
        worktreeSnapshot = await snapshotWorktreeChanges(worktreeHandle, {
          message: "codepilot: snapshot subagent worktree",
        });
        if (worktreeSnapshot.error) {
          finalText +=
            `\n\n[worktree preservation warning] snapshotting failed: ${worktreeSnapshot.error}. ` +
            `The checkout was left at ${worktreeHandle.path} rather than deleting the only copy.`;
        } else if (worktreeSnapshot.changed) {
          finalText +=
            `\n\n[worktree changes — branch ${worktreeHandle.branch}` +
            (worktreeSnapshot.commitSha ? `, snapshot ${worktreeSnapshot.commitSha.slice(0, 12)}` : "") +
            `]\n` +
            `${worktreeSnapshot.diffStat || "(changes preserved)"}\n` +
            (reusedWorktree
              ? `The worktree checkout was left in place for continuation; the branch is kept for review or merge.`
              : `The worktree directory was removed; the branch is kept for review or merge.`);
        } else {
          finalText +=
            reusedWorktree
              ? `\n\n[worktree: no changes; checkout left in place for continuation]`
              : `\n\n[worktree: no changes; temporary branch removed]`;
        }
      } else if (isolationFellBack) {
        // Worktree isolation was requested but could not be provided. Keep this
        // warning after continuations too, because parallel edits are unsafe.
        finalText +=
          `\n\n⚠️ [isolation fell back to parent cwd] worktree isolation was requested but ` +
          `unavailable, so this sub-agent ran in ${effectiveCwd}. Any file edits are NOT ` +
          `isolated — if this was part of a parallel fan-out, verify no two sub-agents wrote ` +
          `the same files.`;
      }
      // Annotate after schema / worktree / SubagentStop so the parent always
      // sees the budget signal on the final handoff text.
      if (budgetExceeded && costBudget !== undefined) {
        finalText +=
          `\n\n[cost budget exceeded: spent $${costSpent.usd.toFixed(4)} of the $${costBudget} subagentMaxCostUSD ceiling — ` +
          `the run stopped at an agent-loop checkpoint. Parent: dispatch a narrower objective or raise the budget; ` +
          `resuming with continue_session_id resumes under the same ceiling.]`;
        outcome = { ...outcome, ok: false };
      }
      if (
        reachedTurnBudget &&
        typeof effectiveMaxSteps === "number" &&
        effectiveMaxSteps > 0
      ) {
        finalText +=
          `\n\n[turn budget reached: ${effectiveMaxSteps}` +
          (outcome.steps > 0 ? `, ${outcome.steps} tool step(s)` : "") +
          `. Parent: resume with continue_session_id if more work is needed; do not re-dispatch the same objective.]`;
      }
      if (droppedTools.length > 0) {
        const poolHint =
          effectiveType === "worker"
            ? "not in this agent_type pool"
            : "not in explore/plan pool (read-only; use agent_type:worker for bash/writes)";
        finalText =
          `Note: dropped tools ${poolHint}: ${droppedTools.join(", ")}.\n\n` + finalText;
      }
      return {
        conclusion: finalText,
        steps: outcome.steps,
        ok: outcome.ok,
        usage: sumUsageFromEvents(events, effectiveModel ?? opts.config.smallModel ?? opts.model),
        sessionId: subagentOwnerId,
        reachedTurnBudget,
      };
      } finally {
        // Never delete unsnapshotted work. The normal path snapshots after
        // SubagentStop; exceptional exits snapshot here before cleanup. When
        // preservation fails, leave the checkout in place instead of destroying
        // the only copy.
        if (worktreeHandle && !reusedWorktree) {
          worktreeSnapshot ??= await snapshotWorktreeChanges(worktreeHandle, {
            message: "codepilot: snapshot subagent worktree",
          }).catch((err) => ({
            changed: true,
            snapshotCreated: false,
            diffStat: "",
            error: (err as Error).message ?? String(err),
          }));
          if (!worktreeSnapshot.error) {
            await removeWorktree(worktreeHandle, {
              keepBranch: worktreeSnapshot.changed,
            }).catch(() => undefined);
          }
        }
      }
    },
  };
}

function joinCodepilot(cwd: string, sub: string): string {
  return projectStatePath(cwd, sub);
}

/** A requested model id, unless the active preset lists its models and this
 * one is not among them (the endpoint would reject it). */
function pickServedModel(opts: SubagentFactoryOptions, requested: string | undefined): string | undefined {
  if (!requested) return undefined;
  const presets = (opts.config as { providers?: Record<string, { models?: string[]; baseURL?: string }> }).providers ?? {};
  const active = Object.values(presets).find((p) => p.baseURL && p.baseURL === opts.config.baseURL);
  if (active?.models && active.models.length > 0 && !active.models.includes(requested)) return undefined;
  return requested;
}
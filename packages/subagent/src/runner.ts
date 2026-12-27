// Sub-agent runner: a thin wrapper around `runAgent` that runs with a fresh
// Sub-agent runner: a child agent with its own transcript and restricted tool
// set that returns only the final text. Built on the shared system prompt with
// an added scope-bounding block (focused worker, returns a structured conclusion).

import { randomUUID } from "node:crypto";
import { defaultAgentFactory, type Agent, type AgentDeps, type AgentFactory, isTransientError } from "@codepilot/agentloop/agent.js";
import { buildForkPrefix } from "./forkSeed.js";
import { sumUsageFromEvents } from "./usage.js";
import { createCostLedger, subagentCostBudget, unpricedCeilingEvent, type TreeCostLedger } from "./subagentCostLedger.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import { effectiveReplayPolicy, ToolRegistry, type ToolReplayPolicy } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { narrowSubagentTools } from "@codepilot/kernel/narrowRegistry.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { buildProvider } from "@codepilot/providers/sessionProviders.js";
import { type MemoryContents, readMemory, readProjectInstructions, summariseMemory } from "@codepilot/memory/memory.js";
import { resolveSandbox, shellEnvironmentNote } from "@codepilot/sandbox/sandbox.js";
import { compileRedactionPatterns, redactSecrets } from "@codepilot/trust/redact.js";
import type { SubagentRunResult, SubagentRunner, SubagentRunSpec } from "./subagentPrimitives.js";
import type { WorktreeSnapshotResult } from "@codepilot/platform/worktree.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import { SubagentStore } from "./subagentStore.js";
import type { CustomAgent } from "@codepilot/skills/customAgents.js";
import { assessSubagentOutcome, extractStructuredJson, structuredOutputBlock, validateAgainstJsonSchema, STRUCTURED_OUTPUT_FOOTER } from "./outcome.js";
import { SUBAGENT_OBJECTIVE_FOOTER, SUBAGENT_PLAN_FOOTER } from "./prompts.js";
import { resolveSubagentPermissions } from "./subagentAdmission.js";
import { setupSubagentIsolation, type SubagentIsolationResult } from "./subagentIsolation.js";
import { finalizeSubagentReport, type SubagentFinalizeResult } from "./subagentFinalize.js";
import { sealUnansweredToolCallsDetailed } from "./subagentSeal.js";
import { cleanupSubagentWorktree, notifySubagentHooks } from "./runnerLifecycle.js";
import { createReportResultCapture, createReportResultTool } from "./reportResultTool.js";

export {
  resolveSubagentPermissions,
  resolveWorktreeRoots,
} from "./subagentAdmission.js";
export {
  sealUnansweredToolCalls,
  sealUnansweredToolCallsDetailed,
} from "./subagentSeal.js";

/** Narrow input the runner passes to the injected system-prompt assembler. */
export interface SubagentPromptRequest {
  cwd: string;
  memory: MemoryContents;
  toolNames: string[];
  sessionNotes?: string | undefined;
  /** Shell dialect facts; absent when the sub-agent has no `bash`. */
  shellEnvironment?: string | undefined;
  model: string;
  provider: string;
  mode: "agent";
  permissionMode: import("@codepilot/contracts/modes.js").PermissionMode;
  subagent: true;
  parentStaticPrefix?: string | undefined;
  subagentProfile: "explore" | "plan" | "worker";
  subagentCustomBody?: string | undefined;
  subagentRoleAddon?: string | undefined;
  scratchDir?: string | undefined;
  projectStateDir?: string | undefined;
  deliveryRoots: string[];
}

export interface SubagentFactoryOptions {
  cwd: string;
  config: CodepilotConfig;
  model: string;
  /** Tree-wide cost accumulator shared by every run this factory spawns,
   * nested or not — one instance per delegation tree. */
  treeCostLedger?: TreeCostLedger | undefined;
  /** Live view of the parent's endpoint. The parent can switch provider /
   * model after the runner is built; sub-agents must follow it. */
  getEndpoint?: (() => { config: CodepilotConfig; model: string }) | undefined;
  /** The parent's permission engine and prompt channel. Sub-agent tool calls
   * are judged by the parent's mode and rules and ask the parent's user, so
   * dispatching a sub-agent never widens what may run unattended. */
  permissions?: PermissionEngine | undefined;
  onPermissionRequest?: AgentDeps["onPermissionRequest"] | undefined;
  /** Parent's structured question channel (tool asks / permission follow-ups).
   * Turn-budget extension is not user-asked — the parent resumes via
   * continue_session_id when more work is needed. */
  onAskUser?: AgentDeps["onAskUser"] | undefined;
  /** Small-model classifier resolving soft permission asks in `auto` mode.
   * Detached children build their own across the process boundary; in-process
   * sub-agents may share the parent's so delegated calls inherit its auto
   * posture instead of falling through to a prompt. */
  permissionClassifier?: AgentDeps["permissionClassifier"] | undefined;
  escalationClassifier?: AgentDeps["escalationClassifier"] | undefined;
  /** Live parent sandbox (so expand-dir grants apply to sub-agents too). */
  getSandbox?: (() => import("@codepilot/sandbox/sandbox.js").ResolvedSandbox) | undefined;
  expandSandboxWritable?: AgentDeps["expandSandboxWritable"] | undefined;
  /** Inherit parent's delivery roots / scratch so worker writes stay on-task. */
  getDeliveryRoots?: (() => string[]) | undefined;
  addDeliveryRoot?: AgentDeps["addDeliveryRoot"] | undefined;
  scratchDir?: () => string | undefined;
  projectStateDir?: () => string | undefined;
  /** Parent session artifact store. When set, sub-agents (including worktree
   * isolation) write/read the same content-addressed store so `art_*` refs in
   * the conclusion remain readable by the parent. */
  getArtifacts?: (() => ArtifactStore) | undefined;
  /** Snapshot of the parent's model-visible events, used to seed a `context:
   * "fork"` sub-agent (trimmed + prepended before the objective). Omitted means
   * forking is unavailable; the sub-agent runs fresh. */
  getParentEvents?: (() => Event[]) | undefined;
  /** The parent's assembled static system prefix, reused verbatim as the head
   * of every sub-agent prompt so a parallel fan-out rides the provider's
   * cached prefix. Live getter — the parent rebuilds its prefix when tools or
   * model-change policy sections shift. */
  getParentStaticPrefix?: () => string | undefined;
  /** System-prompt assembly port. The composition layer (core) owns the
   * concrete assembler; the runner declares only the narrow input it passes,
   * keeping this package free of a tier-5 sibling edge. Must be wired — there
   * is no default. */
  buildSystemPrompt: (req: SubagentPromptRequest) => Promise<NonNullable<AgentDeps["systemPrompt"]>>;
  /** Build the tool registry for the given agent type. */
  buildToolRegistry: (agentType?: "explore" | "plan" | "worker") => ToolRegistry;
  /** Parent hook engine (SubagentStart / SubagentStop / WorktreeCreate). */
  hooks?: HookEngine | undefined;
  /**
   * Optional resolver for custom agents (`.codepilot/agents/*.md`). Called for
   * an `agentType` that isn't a built-in; returns undefined for unknown names
   * (runner falls back to "explore").
   */
  resolveCustomAgent?: (name: string) => Promise<import("@codepilot/skills/customAgents.js").CustomAgent | undefined>;
  /** Post-write formatting + diagnostics, shared with the parent session. */
  postWrite?: AgentDeps["postWrite"] | undefined;
  /** Kernel-internal loop factory; undefined keeps the byte-identical default. */
  agentFactory?: AgentFactory | undefined;
}

export function createSubagentRunner(factoryOpts: SubagentFactoryOptions): SubagentRunner {
  return {
    async run(spec) {
      return executeSubagentRun(factoryOpts, spec);
    },
  };
}

interface PreparedSubagentRun {
  opts: SubagentFactoryOptions;
  custom: CustomAgent | undefined;
  isPlan: boolean;
  effectiveType: "explore" | "worker";
  agent: Agent;
  effectiveModel: string;
  effectiveMaxSteps: number;
  subagentOwnerId: string;
  isResume: boolean;
  store: SubagentStore | null;
  iso: SubagentIsolationResult;
}

type PreparedRunResult = { kind: "refused"; result: SubagentRunResult } | ({ kind: "ready" } & PreparedSubagentRun);

async function prepareSubagentRun(factoryOpts: SubagentFactoryOptions, spec: SubagentRunSpec): Promise<PreparedRunResult> {
  const { cwd, agentType, model, maxSteps, isolation, resumeSessionId, ownerId, sharedWorktreePath } = spec;
  const live = factoryOpts.getEndpoint?.();
  const opts: SubagentFactoryOptions = live ? { ...factoryOpts, config: live.config, model: live.model } : factoryOpts;
  // An already-exhausted tree pool refuses the run before a single provider
  // roundtrip is spent: crossing runs trip mid-flight at their checkpoints,
  // but a fresh spawn can be stopped at the gate.
  if (opts.treeCostLedger?.exceeded) {
    return {
      kind: "refused",
      result: {
        conclusion:
          `Refused: the delegation tree already exhausted its $${opts.treeCostLedger.budgetUsd} ` +
          `subagentTreeMaxCostUSD ceiling (tree-wide spend $${opts.treeCostLedger.usd.toFixed(4)}). ` +
          `Complete the remaining work directly or raise the tree budget.`,
        steps: 0,
        ok: false,
      },
    };
  }
  // Resolve a custom agent definition when the type isn't a built-in.
  const isBuiltin = agentType === "explore" || agentType === "plan" || agentType === "worker" || agentType === undefined;
  const custom = !isBuiltin && opts.resolveCustomAgent ? await opts.resolveCustomAgent(agentType!).catch(() => undefined) : undefined;
  // The requested built-in type, before it is collapsed to a tool surface.
  // "plan" shares explore's read-only surface but gets its own role/footer.
  const isPlan = agentType === "plan" && !custom;
  // Effective type: custom agents use "worker" as the base tool surface
  // (so their frontmatter `tools` allowlist can narrow it); unknown
  // custom names fall back to "explore". "plan" maps to the read-only surface.
  const effectiveType: "explore" | "worker" = custom ? "worker" : agentType === "worker" ? "worker" : "explore";
  const agent = (opts.agentFactory ?? defaultAgentFactory)();
  const effectiveModel = pickServedModel(opts, model) ?? pickServedModel(opts, custom?.model) ?? pickServedModel(opts, opts.config.smallModel) ?? opts.model;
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
  // Durable transcript store: persists this sub-agent's replayable events
  // (so it can be CONTINUED) and a small meta sidecar (e.g. which worktree it
  // ran in, so a continue re-attaches to that checkout).
  const stateDir = opts.projectStateDir?.();
  const store = stateDir ? new SubagentStore(stateDir) : null;
  const iso: SubagentIsolationResult = await setupSubagentIsolation({
    isolation,
    sharedWorktreePath,
    isResume,
    store,
    ownerId: subagentOwnerId,
    cwd,
    label: custom?.name ?? agentType ?? "subagent",
    hooks: opts.hooks,
    resolveBaseSandbox: () => opts.getSandbox?.() ?? resolveSandbox(opts.config.sandbox, cwd),
    parentDeliveryRoots: () => opts.getDeliveryRoots?.() ?? [],
  });

  return {
    kind: "ready",
    opts,
    custom,
    isPlan,
    effectiveType,
    agent,
    effectiveModel,
    effectiveMaxSteps,
    subagentOwnerId,
    isResume,
    store,
    iso,
  };
}

interface PreparedSubagentPrompt {
  restricted: ToolRegistry;
  droppedTools: string[];
  reportCapture: ReturnType<typeof createReportResultCapture> | null;
  artifacts: ArtifactStore;
  permissions: ReturnType<typeof resolveSubagentPermissions>;
  subagentProfile: "explore" | "plan" | "worker";
  sys: NonNullable<AgentDeps["systemPrompt"]>;
}

async function prepareSubagentPrompt(opts: SubagentFactoryOptions, prep: PreparedSubagentRun, spec: SubagentRunSpec): Promise<PreparedSubagentPrompt> {
  const { cwd, tools, omitMemory, outputSchema } = spec;
  const { custom, isPlan, effectiveType, effectiveModel, iso } = prep;
  const { effectiveCwd, isolationNote } = iso;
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
  const droppedTools = narrowed.dropped;
  // Structured-output runs get the one-shot report_result guard tool. The
  // narrowed registry ALIASES the shared pool when no narrowing was
  // requested, so the injection must copy first — registering on the
  // shared pool would leak a run-scoped capture channel into the parent
  // and every sibling.
  const reportCapture = outputSchema ? createReportResultCapture() : null;
  const restricted = reportCapture ? narrowed.registry.snapshot() : narrowed.registry;
  if (reportCapture && outputSchema) {
    restricted.register(createReportResultTool(outputSchema, reportCapture));
  }
  // Prefer the parent's store so worktree sub-agents' art_* refs stay
  // readable after the child ends. Fall back to a cwd-local store when the
  // host did not wire one (tests / standalone runners).
  const artifacts = opts.getArtifacts?.() ?? new ArtifactStore(joinCodepilot(effectiveCwd, "artifacts"));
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
  const memory: MemoryContents = omitMemory || isPlan ? {} : summariseMemory(await readMemory(cwd));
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
  const subagentProfile = isPlan ? "plan" : effectiveType === "worker" || custom ? "worker" : "explore";
  const sys = await opts.buildSystemPrompt({
    cwd: effectiveCwd,
    memory,
    toolNames: restricted.names(),
    sessionNotes: isolationNote || undefined,
    shellEnvironment: restricted.get("bash") ? await shellEnvironmentNote(opts.config.shellPath) : undefined,
    model: effectiveModel ?? opts.model,
    provider: opts.config.provider ?? "anthropic",
    mode: "agent",
    permissionMode: custom?.permissionMode ?? "auto-edit",
    subagent: true,
    parentStaticPrefix: opts.getParentStaticPrefix?.(),
    subagentProfile,
    subagentCustomBody: custom?.body,
    subagentRoleAddon: outputSchema ? structuredOutputBlock(outputSchema) : undefined,
    scratchDir: opts.scratchDir?.(),
    projectStateDir: opts.projectStateDir?.(),
    deliveryRoots: opts.getDeliveryRoots?.() ?? [],
  });
  return {
    restricted,
    droppedTools,
    reportCapture,
    artifacts,
    permissions,
    subagentProfile,
    sys,
  };
}

interface PreparedSubagentTranscript {
  priorEvents: Event[];
  resuming: boolean;
  initial: Event;
  initialText: string;
  forkPrefix: Event[];
  provider: ReturnType<typeof buildProvider>;
  replayPolicyFor: (toolName: string) => ToolReplayPolicy;
}

async function prepareSubagentTranscript(
  opts: SubagentFactoryOptions,
  prep: PreparedSubagentRun,
  prompt: PreparedSubagentPrompt,
  spec: SubagentRunSpec,
): Promise<PreparedSubagentTranscript> {
  const { objective, continueText, context, forkMaxTokens, onLiveEvent, outputSchema } = spec;
  const { isPlan, isResume, store, subagentOwnerId, effectiveModel } = prep;
  const { restricted } = prompt;
  // Load a prior transcript when continuing an existing sub-agent. A
  // crash can leave a started tool unanswered; seal it before the new
  // follow-up is admitted so the durable log and the provider transcript
  // carry the same structured outcome evidence.
  const rawPriorEvents: Event[] = isResume && store ? await store.load(subagentOwnerId) : [];
  const replayPolicyFor = (toolName: string): ToolReplayPolicy => effectiveReplayPolicy(restricted.get(toolName));
  const sealedPrior = sealUnansweredToolCallsDetailed(rawPriorEvents, replayPolicyFor);
  if (store && sealedPrior.added.length > 0) {
    await store.appendAll(subagentOwnerId, sealedPrior.added);
  }
  const priorEvents = sealedPrior.events;
  const resuming = isResume && priorEvents.length > 0;

  const userMessageId = `msg_${randomUUID()}`;
  const footer = outputSchema ? STRUCTURED_OUTPUT_FOOTER : isPlan ? SUBAGENT_PLAN_FOOTER : SUBAGENT_OBJECTIVE_FOOTER;
  // A resumed sub-agent already knows its role and prior context: send the
  // bare follow-up (no task/footer preamble). A fresh run gets the task text
  // + conclusion-format footer (no "OBJECTIVE:" label — the system prompt
  // already names the task conceptually).
  const initialText = resuming ? (continueText ?? objective) : `${objective}\n\n${footer}`;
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

  const forkPrefix = context === "fork" && !resuming ? buildForkPrefix(opts.getParentEvents, forkMaxTokens) : [];

  // Provider construction stays behind input admission: a missing or
  // rewritten endpoint must fail the run after the accepted objective is
  // already recoverable, never erase that acceptance evidence.
  const provider = buildProvider({
    ...opts.config,
    model: effectiveModel ?? opts.config.model,
    smallModel: effectiveModel ?? opts.config.smallModel ?? opts.config.model,
  });
  return {
    priorEvents,
    resuming,
    initial,
    initialText,
    forkPrefix,
    provider,
    replayPolicyFor,
  };
}

type SubagentOutcome = ReturnType<typeof assessSubagentOutcome>;
type SubagentCostLedger = ReturnType<typeof createCostLedger>;

interface SubagentRuntime {
  maxSubAttempts: number;
  costBudget: number | undefined;
  runAbort: AbortController;
  costLedger: SubagentCostLedger;
  degenerationEnabled: boolean;
  events: Event[];
  reachedTurnBudget: boolean;
  outcome: SubagentOutcome;
  makeDeps: (maxTurns: number) => AgentDeps;
}

function createSubagentRuntime(
  opts: SubagentFactoryOptions,
  prep: PreparedSubagentRun,
  prompt: PreparedSubagentPrompt,
  transcript: PreparedSubagentTranscript,
  spec: SubagentRunSpec,
): SubagentRuntime {
  const { onLiveEvent, signal, mailbox, parentSpan, outputSchema, depth, agentType } = spec;
  const { effectiveModel, subagentOwnerId, store, iso } = prep;
  const { effectiveCwd, worktreeSandbox, worktreeDeliveryRoots } = iso;
  const { restricted, artifacts, permissions, subagentProfile, sys } = prompt;
  const { provider } = transcript;
  // Sub-agent retry: the whole sub-agent run is retried in place for
  // transient failures only (rate limit, dropped socket, gateway 5xx),
  // with exponential backoff. Deterministic failures (bad schema,
  // genuine blocker) are returned on the first attempt — retrying them
  // would just burn tokens.
  const maxSubAttempts = Math.max(1, opts.config.turnRetries ?? 2);
  // Cost ceiling for the whole run (retries included): the ledger trips
  // the shared abort once cumulative spend crosses it; unpriced models
  // surface degraded enforcement instead of a silent no-op.
  const costBudget = subagentCostBudget(opts.config.subagentMaxCostUSD);
  const runAbort = new AbortController();
  const forwardExternalAbort = (): void => runAbort.abort();
  if (signal) {
    if (signal.aborted) runAbort.abort();
    else signal.addEventListener("abort", forwardExternalAbort, { once: true });
  }
  const degenerationEnabled = opts.config.degeneration?.enabled !== false;
  let runtime: SubagentRuntime;
  const costLedger = createCostLedger({
    budgetUsd: costBudget,
    tree: opts.treeCostLedger,
    model: effectiveModel ?? opts.config.smallModel ?? opts.model,
    onExceeded: () => runAbort.abort(),
    onDegraded: () => {
      const ev = unpricedCeilingEvent(costBudget ?? 0, effectiveModel ?? opts.config.smallModel ?? opts.model) as Event;
      runtime.events.push(ev);
      void Promise.resolve(store?.append(subagentOwnerId, ev)).catch(() => undefined);
      try {
        onLiveEvent?.(ev);
      } catch {
        /* listener must not break the run */
      }
    },
  });
  runtime = {
    maxSubAttempts,
    costBudget,
    runAbort,
    costLedger,
    degenerationEnabled,
    events: [],
    reachedTurnBudget: false,
    outcome: assessSubagentOutcome([], { degenerationEnabled }),
    makeDeps: (maxTurns: number): AgentDeps => ({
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
      config: {
        ...opts.config,
        model: effectiveModel ?? opts.config.smallModel,
      },
      cwd: effectiveCwd,
      sessionId: subagentOwnerId,
      // Profile-scoped affinity key: same-profile siblings share one byte-
      // identical specialist prefix, so later children ride the cache the first
      // warmed; constant across turns+resume keeps within-child affinity.
      promptCacheKey: `cp-sub:${subagentProfile ?? agentType ?? "agent"}`,
      systemPrompt: sys,
      // 0 = unlimited; must set explicitly so parent config.maxTurns is not inherited.
      maxTurns,
      isSubagent: true,
      // Wind-down / stall locks pick Findings vs Plan section headers from this.
      subagentProfile,
      // Abort wire for the run: external interruption and the cost ceiling
      // share one signal, honoured at every agent-loop checkpoint.
      signal: runAbort.signal,
      parentSpan,
      ...(costBudget !== undefined || opts.treeCostLedger !== undefined ? { onUsage: (u) => costLedger.track(u) } : {}),
      // When a structured result is requested on an OpenAI-dialect provider,
      // additionally constrain output with native json_schema. The prompt+parse
      // path still runs, so this is a strict upgrade (native where available,
      // prompt-only elsewhere).
      responseFormat: outputSchema && provider.name === "openai" ? { name: "subagent_result", schema: outputSchema, strict: false } : undefined,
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
        if (e.type !== "activity") runtime.events.push(e);
        try {
          onLiveEvent?.(e);
        } catch {
          /* a UI listener must not break the run */
        }
      },
      permissionClassifier: opts.permissionClassifier,
      escalationClassifier: opts.escalationClassifier,
      onPermissionRequest: opts.onPermissionRequest,
      onAskUser: opts.onAskUser,
      postWrite: opts.postWrite,
      redactText: redactSecrets,
      redactPatterns: compileRedactionPatterns(opts.config.redact?.patterns),
    }),
  };
  return runtime;
}

async function runSubagentAttempts(params: {
  agent: Agent;
  runtime: SubagentRuntime;
  baseHistory: Event[];
  initialText: string;
  maxSubAttempts: number;
  replayPolicyFor: (toolName: string) => ToolReplayPolicy;
  store: SubagentStore | null;
  subagentOwnerId: string;
  effectiveMaxSteps: number;
  degenerationEnabled: boolean;
  signal: AbortSignal | undefined;
}): Promise<void> {
  const { agent, runtime, baseHistory, initialText, maxSubAttempts, replayPolicyFor, store, subagentOwnerId, effectiveMaxSteps, degenerationEnabled, signal } =
    params;
  let carried: Event[] = [];
  for (let attempt = 0; attempt < maxSubAttempts; attempt++) {
    // First attempt starts clean; a transient retry carries the previous
    // attempt's partial transcript (with unanswered tool_use sealed) so a
    // 40-step run that hits one 429 does not pay for all 40 again.
    runtime.events = [];
    runtime.reachedTurnBudget = false;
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
        runtime.makeDeps(effectiveMaxSteps ?? 0),
      );
      runtime.reachedTurnBudget = run.reachedTurnBudget === true;
    } catch (err) {
      threw = err as Error;
    }
    runtime.outcome = threw
      ? {
          ok: false,
          steps: 0,
          conclusion: `### Blocker\nSub-agent run threw: ${threw.message}`,
        }
      : assessSubagentOutcome(runtime.events, { degenerationEnabled });

    const lastAttempt = attempt === maxSubAttempts - 1;
    const failureText = threw ? threw.message : runtime.outcome.conclusion;
    // Retry only transient failures, and only if we have attempts left. An
    // external abort is terminal even though "aborted" also matches the
    // provider-transient heuristic: retrying after cancellation risks
    // repeating side effects and delays worktree/audit cleanup.
    if (runtime.outcome.ok || lastAttempt || runtime.runAbort.signal.aborted || !isTransientError(failureText)) break;
    const sealedAttempt = sealUnansweredToolCallsDetailed(runtime.events, replayPolicyFor);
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
        runtime.runAbort.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      if (runtime.runAbort.signal.aborted) onAbort();
      else
        runtime.runAbort.signal.addEventListener("abort", onAbort, {
          once: true,
        });
    });
    if (retryCancelled || runtime.runAbort.signal.aborted) break;
  }
}

function applyStructuredOutput(
  initialText: string,
  initialOutcome: SubagentOutcome,
  outputSchema: Record<string, unknown> | undefined,
  reportCapture: ReturnType<typeof createReportResultCapture> | null,
): { finalText: string; outcome: SubagentOutcome } {
  let finalText = initialText;
  let outcome = initialOutcome;
  // When a structured output was requested, extract + validate the JSON
  // so the parent receives a clean fenced block (or a clear error).
  // Skip schema validation on hard failures — the blocker text is not JSON.
  if (outputSchema && outcome.ok) {
    // Preference order: the guarded report_result capture (validated at
    // the tool boundary, corrective feedback on violation) — then, demoted
    // to fallback, best-effort JSON extraction from the final prose, now
    // validated against the same contract instead of trusted blindly.
    if (reportCapture?.captured) {
      finalText = `\`\`\`json\n${JSON.stringify(reportCapture.payload, null, 2)}\n\`\`\``;
    } else {
      const parsed = extractStructuredJson(finalText);
      if (parsed.ok) {
        const verdict = validateAgainstJsonSchema(parsed.value, outputSchema);
        if (verdict.ok) {
          finalText = `\`\`\`json\n${JSON.stringify(parsed.value, null, 2)}\n\`\`\``;
        } else {
          const listed = verdict.errors.slice(0, 8).join("; ");
          finalText = `(sub-agent returned JSON that violates the output schema: ${listed})\n\n` + `Raw conclusion:\n${finalText}`;
          outcome = { ...outcome, ok: false, conclusion: finalText };
        }
      } else {
        finalText = `(sub-agent did not return valid JSON matching the schema: ${parsed.error})\n\n` + `Raw conclusion:\n${finalText}`;
        outcome = { ...outcome, ok: false, conclusion: finalText };
      }
    }
  }
  return { finalText, outcome };
}

async function runSubagentStopContinuations(params: {
  opts: SubagentFactoryOptions;
  custom: CustomAgent | undefined;
  isPlan: boolean;
  effectiveType: "explore" | "worker";
  agent: Agent;
  runtime: SubagentRuntime;
  outputSchema: Record<string, unknown> | undefined;
  effectiveMaxSteps: number;
  finalText: string;
  outcome: SubagentOutcome;
}): Promise<{ finalText: string; outcome: SubagentOutcome }> {
  const { opts, custom, isPlan, effectiveType, agent, runtime, outputSchema, effectiveMaxSteps } = params;
  let { finalText, outcome } = params;
  // SubagentStop: can block like Stop; continue the sub-agent with feedback.
  const stopType = custom?.name ?? (isPlan ? "plan" : effectiveType);
  const stopCap = typeof opts.config.stopHookBlockCap === "number" && opts.config.stopHookBlockCap >= 0 ? opts.config.stopHookBlockCap : 8;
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
      finalText += `\n\n[SubagentStop kept blocking after ${stopCap} continue(s); returning as-is.]`;
      break;
    }

    stopContinueCount += 1;
    stopHookActive = true;
    const reason = stopResult.reason?.trim() || "SubagentStop blocked ending without a reason.";
    const continueText =
      `<subagent_stop_continue count="${stopContinueCount}" cap="${stopCap}">\n` +
      `${reason}\n` +
      `Address this feedback and produce an updated conclusion.\n` +
      `</subagent_stop_continue>`;

    try {
      await agent.run({ history: runtime.events.slice(), userText: continueText }, runtime.makeDeps(effectiveMaxSteps ?? 0));
    } catch (err) {
      outcome = {
        ok: false,
        steps: outcome.steps,
        conclusion: `### Blocker\nSub-agent continue threw: ${(err as Error).message}`,
      };
      finalText = outcome.conclusion;
      break;
    }
    outcome = assessSubagentOutcome(runtime.events, {
      degenerationEnabled: opts.config.degeneration?.enabled !== false,
    });
    finalText = outcome.conclusion;
    if (outputSchema && outcome.ok) {
      const parsed = extractStructuredJson(finalText);
      if (parsed.ok) {
        finalText = `\`\`\`json\n${JSON.stringify(parsed.value, null, 2)}\n\`\`\``;
      }
    }
  }
  return { finalText, outcome };
}

async function executeSubagentRun(factoryOpts: SubagentFactoryOptions, spec: SubagentRunSpec): Promise<SubagentRunResult> {
  const prep = await prepareSubagentRun(factoryOpts, spec);
  if (prep.kind === "refused") return prep.result;
  const { opts, custom, isPlan, effectiveType, agent, effectiveModel, effectiveMaxSteps, subagentOwnerId, store, iso } = prep;
  const { worktreeHandle, effectiveCwd, isolationFellBack, reusedWorktree } = iso;
  let worktreeSnapshot: WorktreeSnapshotResult | undefined;

  try {
    const prompt = await prepareSubagentPrompt(opts, prep, spec);
    const transcript = await prepareSubagentTranscript(opts, prep, prompt, spec);
    const runtime = createSubagentRuntime(opts, prep, prompt, transcript, spec);
    await notifySubagentHooks(opts.hooks, prep, spec);
    const baseHistory = transcript.resuming
      ? [...transcript.priorEvents, transcript.initial]
      : transcript.forkPrefix.length > 0
        ? [...transcript.forkPrefix, transcript.initial]
        : [transcript.initial];
    await runSubagentAttempts({
      agent,
      runtime,
      baseHistory,
      initialText: transcript.initialText,
      maxSubAttempts: runtime.maxSubAttempts,
      replayPolicyFor: transcript.replayPolicyFor,
      store,
      subagentOwnerId,
      effectiveMaxSteps,
      degenerationEnabled: runtime.degenerationEnabled,
      signal: spec.signal,
    });

    // Replay the adopted attempt's events to the external listener so the
    // host sees exactly one clean run (failed attempts are not forwarded).
    if (spec.onEvent) for (const e of runtime.events) spec.onEvent(e);

    const initial = applyStructuredOutput(runtime.outcome.conclusion, runtime.outcome, spec.outputSchema, prompt.reportCapture);
    const continued = await runSubagentStopContinuations({
      opts,
      custom,
      isPlan,
      effectiveType,
      agent,
      runtime,
      outputSchema: spec.outputSchema,
      effectiveMaxSteps,
      finalText: initial.finalText,
      outcome: initial.outcome,
    });
    const finalized: SubagentFinalizeResult = await finalizeSubagentReport({
      finalText: continued.finalText,
      outcome: continued.outcome,
      worktreeHandle,
      reusedWorktree,
      isolationFellBack,
      effectiveCwd,
      costLedger: runtime.costLedger,
      costBudget: runtime.costBudget,
      treeCostLedger: opts.treeCostLedger,
      reachedTurnBudget: runtime.reachedTurnBudget,
      effectiveMaxSteps,
      droppedTools: prompt.droppedTools,
      effectiveType,
    });
    worktreeSnapshot = finalized.worktreeSnapshot;
    return {
      conclusion: finalized.finalText,
      steps: finalized.outcome.steps,
      ok: finalized.outcome.ok,
      usage: sumUsageFromEvents(runtime.events, effectiveModel ?? opts.config.smallModel ?? opts.model),
      sessionId: subagentOwnerId,
      reachedTurnBudget: runtime.reachedTurnBudget,
      agentType: spec.agentType ?? effectiveType,
      model: effectiveModel ?? opts.config.smallModel ?? opts.model,
    };
  } finally {
    await cleanupSubagentWorktree(opts.hooks, worktreeHandle, reusedWorktree, worktreeSnapshot);
  }
}

function joinCodepilot(cwd: string, sub: string): string {
  return projectStatePath(cwd, sub);
}

/** A requested model id, unless the active preset lists its models and this
 * one is not among them (the endpoint would reject it). */
function pickServedModel(opts: SubagentFactoryOptions, requested: string | undefined): string | undefined {
  if (!requested) return undefined;
  const presets =
    (
      opts.config as {
        providers?: Record<string, { models?: string[] | undefined; baseURL?: string | undefined }> | undefined;
      }
    ).providers ?? {};
  const active = Object.values(presets).find((p) => p.baseURL && p.baseURL === opts.config.baseURL);
  if (active?.models && active.models.length > 0 && !active.models.includes(requested)) return undefined;
  return requested;
}

// Session built-in tool registration: the wiring table is testable and
// session.ts does not own every tool import.

import { createDefaultBackendFactory } from "@codepilot/browser/factory.js";
import { BrowserSessionManager } from "@codepilot/browser/manager.js";
import { createBrowserTools } from "@codepilot/browser/tools.js";
import { loadConfig } from "@codepilot/config/load.js";
import { extractPlan } from "@codepilot/context/compaction.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import type { ImageGenConfig } from "@codepilot/contracts/web.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ToolDef, ToolRegistry } from "@codepilot/kernel/types.js";
import { FileMemorySink } from "@codepilot/memory/memory.js";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { projectStatePath, scratchDir } from "@codepilot/platform/projectState.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { CustomAgent } from "@codepilot/skills/customAgents.js";
import { snapshotDetachedEndpoint } from "@codepilot/subagent/detachedSpec.js";
import { createGoalId } from "@codepilot/subagent/goal.js";
import { writePlanFile } from "@codepilot/subagent/plans.js";
import { SubagentAdmission } from "@codepilot/subagent/subagentAdmission.js";
import { createTreeCostLedger } from "@codepilot/subagent/subagentCostLedger.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";
import { buildSystemPrompt } from "@codepilot/system-prompt";
import { apiRequestTool } from "@codepilot/tools/apiRequest.js";
import { makeLspNavigateTool } from "@codepilot/tools/lspNavigate.js";
import { createSkillTool, type SkillToolHandle } from "@codepilot/tools/skill.js";
import type { RedactionPattern } from "@codepilot/trust/redact.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { LspManager } from "@codepilot/workspace/lsp.js";
import type { PostWrite } from "@codepilot/workspace/postWrite.js";
import { browserHostChannel } from "./browserHostRegistry.js";
import { readCookieJar } from "./browserLoginState.js";
import { createSubagentRunner } from "./subagent/subagent.js";
import {
  applyPatchTool,
  artifactCreateTool,
  artifactDeleteTool,
  artifactListTool,
  artifactUpdateTool,
  askUserQuestionTool,
  type BackgroundSubagentMeta,
  type BackgroundSubagentRegistry,
  bashKillTool,
  bashOutputTool,
  bashTool,
  diagnosticsTool,
  editFileTool,
  globTool,
  goalTool,
  grepTool,
  harnessBridgeTool,
  imageGenTool,
  lsTool,
  makeCodeModeTool,
  makeMcpMetaTool,
  makeToolCatalogTool,
  memoryWriteTool,
  notebookEditTool,
  planTool,
  readArtifactTool,
  readFileTool,
  readImageTool,
  resolveImageEndpoint,
  resolveVideoEndpoint,
  scheduleTool,
  sessionReadTool,
  sessionSearchTool,
  startNewTaskTool,
  suggestModeTool,
  taskBatchTool,
  taskTeamTool,
  taskTool,
  type TaskToolWiring,
  videoGenTool,
  webFetchTool,
  webSearchTool,
  writeFileTool,
  writeStdinTool,
} from "./tools/index.js";
export interface BuiltinHostPart1 {
  /** Live prompt cache — sub-agent prompts reuse the assembled static prefix
   * verbatim as their byte head (prefix-cache sharing across a fan-out). */
  systemPromptCache?: { staticPrefix: string } | null | undefined;
  sandbox: Pick<import("./sessionDomains.js").SessionSandboxDomain, "expandWritablePath" | "addDeliveryRoot">;
  history: Pick<import("./sessionDomains.js").SessionHistoryDomain, "getEvents">;
  toolRegistry: ToolRegistry;
  config: CodepilotConfig;
  /** Active provider preset id when the session switched via useProvider —
   * detached endpoint snapshots carry it so the child re-flattens the same
   * preset (apiKey/headers) after reloading config. */
  activeProviderId?: string | undefined;
  cwd: string;
  id: string;
  mode: AgentMode;
  model: string;
  events: readonly Event[];
  autoAcceptModeSuggestions: boolean;
  activeGoalId?: string | undefined;
  onGoalRequest?: SessionOptions["onGoalRequest"] | undefined;
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  onAskUser?: SessionOptions["onAskUser"] | undefined;
  permissionEngine: PermissionEngine;
  sandboxResolution: ResolvedSandbox;
  deliveryRoots: readonly string[];
  setBrowserManager(value: import("@codepilot/browser/manager.js").BrowserSessionManager | null): void;
  setActiveGoalId(value: string | undefined): void;
  setLastPlanSlug(value: string | null): void;
  setTreeCostLedger(value: import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger | undefined): void;
  setSubagentAdmission(value: import("@codepilot/subagent/subagentAdmission.js").SubagentAdmission | undefined): void;
}

export interface BuiltinHostPart2 {
  artifacts: ArtifactStore;
  customAgents: ReadonlyMap<string, CustomAgent>;
  postWrite: PostWrite;
  hooks: HookEngine;
  redactPatterns: readonly RedactionPattern[];
  backgroundSubagents: BackgroundSubagentRegistry;
  skillToolHandle: SkillToolHandle | null;
  setSkillToolHandle(value: SkillToolHandle | null): void;
  lspManager: LspManager | null;
  setLspManager(value: LspManager | null): void;
  browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null;
  lastPlanSlug: string | null;
  treeCostLedger?: import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger | undefined;
  subagentAdmission?: import("@codepilot/subagent/subagentAdmission.js").SubagentAdmission | undefined;
  /** Live MCP manager (null until startup finishes / when none configured). */
  introspection: Pick<import("./sessionDomains.js").SessionIntrospectionDomain, "getMcpManager">;
  compaction: { clearWorkingContext(reason?: string): Promise<boolean> };
  getEvents(): Event[];
  deliverBackgroundCompletion(meta: BackgroundSubagentMeta): void;
  wireHookResolvers(subagentRunner: ReturnType<typeof createSubagentRunner> | undefined): void;
}

export type BuiltinHost = BuiltinHostPart1 & BuiltinHostPart2;

export function registerSessionBuiltins(host: BuiltinHost): void {
  host.toolRegistry.register(bashTool);
  host.toolRegistry.register(bashOutputTool);
  host.toolRegistry.register(bashKillTool);
  host.toolRegistry.register(writeStdinTool);
  host.toolRegistry.register(notebookEditTool);
  host.toolRegistry.register(webFetchTool);
  host.toolRegistry.register(webSearchTool);
  // image_gen / video_gen are opt-in: only register when an endpoint is
  // configured (baseURL + apiKey), since not every provider can generate
  // images. Each session gets its own copy carrying its own endpoint/key:
  // writing `config` onto the shared module object let the newest session's
  // image endpoint serve every session in a multi-session (serve) process.
  // Construction is just the first sync — the same helper re-syncs on
  // reload / prompt admission when the endpoint config changes mid-session.
  syncMediaGenTools(host);
  host.toolRegistry.register(readFileTool);
  host.toolRegistry.register(readImageTool);
  host.toolRegistry.register(writeFileTool);
  host.toolRegistry.register(editFileTool);
  host.toolRegistry.register(applyPatchTool);
  // Opt-out: `codeMode.enabled: false` drops the tool from the schema table.
  // Bound to the live registry so deferred tools are reachable via tools.*.
  // The runner is wired further below where the rest of the task plumbing
  // lives; the getter stays lazy so scripts — which only run long after
  // registration — always see the wired instance.
  const codeModeRefs: CodeModeRuntimeRefs = {};
  if (host.config.codeMode?.enabled !== false) {
    host.toolRegistry.register(
      makeCodeModeTool(() => host.toolRegistry, {
        getRunner: () => codeModeRefs.codeModeRunner,
        getAdmission: () => codeModeRefs.subagentAdmission,
        sandboxActive: host.sandboxResolution.mode !== "off",
      }),
    );
  }
  // harness_bridge invokes an external agent CLI as a
  // sandboxed subprocess. Opt-in: only register when explicitly enabled, so
  // the tool table isn't polluted on hosts without those CLIs installed.
  if (host.config.enableHarnessBridge === true) {
    host.toolRegistry.register(harnessBridgeTool);
  }
  host.toolRegistry.register(apiRequestTool);
  host.toolRegistry.register(diagnosticsTool);
  host.toolRegistry.register(globTool);
  host.toolRegistry.register(grepTool);
  host.toolRegistry.register(lsTool);
  host.toolRegistry.register(readArtifactTool);
  host.toolRegistry.register(askUserQuestionTool);

  const { memoryWrite, plan, task, taskTeam, taskBatch } = registerPerSessionBuiltinTools(host);
  wireMemorySinkAndPlan(host, memoryWrite, plan);
  createSubagentWiring(host, task, [taskTeam, taskBatch], codeModeRefs);
}

interface CodeModeRuntimeRefs {
  codeModeRunner?: ReturnType<typeof createSubagentRunner> | undefined;
  subagentAdmission?: SubagentAdmission | undefined;
}

export interface BrowserControlHost {
  config: CodepilotConfig;
  id: string;
  browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null;
  setBrowserManager?: ((value: import("@codepilot/browser/manager.js").BrowserSessionManager | null) => void) | undefined;
  toolRegistry?: ToolRegistry | undefined;
}

const BROWSER_TASK_PROMPT_PREFIX = "The user explicitly invoked browser control.";

/** True when a prompt carries the explicit user `/browser <task>` command or
 * its model-facing expansion. Ordinary prompts never activate browser tools. */
export function isBrowserControlPrompt(displayAs: string | undefined, text: string): boolean {
  const shown = displayAs?.trim();
  if (shown && /^[/／]browser(?:\s|$)/i.test(shown)) return true;
  return text.trimStart().startsWith(BROWSER_TASK_PROMPT_PREFIX);
}

/** True when a transcript already records explicit browser control use, so a
 * resumed session restores the same tool surface it had before reload. */
export function browserControlInvokedInEvents(events: readonly Event[]): boolean {
  for (const e of events) {
    if (e.type === "browser_direct") return true;
    if (e.type !== "message" || e.role !== "user") continue;
    const first = e.content.find((b) => b.type === "text");
    const text = first?.type === "text" ? first.text : "";
    if (isBrowserControlPrompt(e.displayAs, text)) return true;
  }
  return false;
}

/** Lazily attach the session browser manager and its model tools. Called only
 * for an explicit `/browser` invocation (or when resuming a transcript that
 * already used it), never merely because `browser.enabled` is true. */
export function activateBrowserTools(host: BrowserControlHost): boolean {
  if (!host.config.browser?.enabled) return false;
  let changed = false;
  if (!host.browserManager) {
    if (!host.setBrowserManager) return false;
    host.setBrowserManager(
      new BrowserSessionManager({
        backendFactory: createDefaultBackendFactory(host.config.browser, {
          desktopChannel: () => browserHostChannel(host.id),
        }),
        seedCookies: () => readCookieJar(),
      }),
    );
    changed = true;
  }
  if (host.toolRegistry && !host.toolRegistry.get("browser_open")) {
    for (const tool of createBrowserTools({
      manager: host.browserManager!,
      getConfig: () => {
        const browser = host.config.browser;
        if (!browser) return undefined;
        return browser.evaluate !== undefined ? { evaluate: browser.evaluate } : {};
      },
    })) {
      host.toolRegistry.register(tool);
    }
    changed = true;
  }
  return changed;
}

// The tools below carry per-session wiring (sink, plan file, sub-agent
// runner). The exported objects are module singletons shared by every
// session in the process, so each session registers its own copy —
// mutating the shared one let the newest session's runner (its endpoint,
// cwd and transcript) serve every other session's `task` calls.
function registerPerSessionBuiltinTools(host: BuiltinHost): {
  memoryWrite: typeof memoryWriteTool;
  plan: typeof planTool;
  task: typeof taskTool;
  taskTeam: typeof taskTeamTool;
  taskBatch: typeof taskBatchTool;
} {
  const memoryWrite = { ...memoryWriteTool };
  const plan = { ...planTool };
  const task = { ...taskTool };
  const taskTeam = { ...taskTeamTool };
  const taskBatch = { ...taskBatchTool };
  // start_new_task: model-triggered task boundary → clearWorkingContext.
  const startNewTask = { ...startNewTaskTool };
  startNewTask.onStartNewTask = (reason) => host.compaction.clearWorkingContext(reason);
  host.toolRegistry.register(startNewTask);
  // suggest_mode: model proposes a collaboration-mode switch; the user
  // approves via PermissionCard (Allow once / Always / Deny).
  const suggestMode = { ...suggestModeTool };
  suggestMode.currentMode = () => host.mode;
  host.toolRegistry.register(suggestMode);
  // goal: escalate into a multi-round loop or report terminal status.
  const goal = { ...goalTool };
  goal.onStartGoal = async (objective, maxRounds, reason) => {
    if (!host.onGoalRequest) return false;
    const goalId = createGoalId();
    const accepted = await host.onGoalRequest({
      objective,
      ...(maxRounds ? { maxRounds } : {}),
      ...(reason ? { reason } : {}),
      goalId,
    });
    if (!accepted) return false;
    host.setActiveGoalId(goalId);
    return { accepted: true, goalId };
  };
  host.toolRegistry.register(goal);
  host.toolRegistry.register(memoryWrite);
  host.toolRegistry.register(scheduleTool);
  host.toolRegistry.register(sessionSearchTool);
  host.toolRegistry.register(sessionReadTool);
  host.toolRegistry.register(artifactCreateTool);
  host.toolRegistry.register(artifactUpdateTool);
  host.toolRegistry.register(artifactListTool);
  host.toolRegistry.register(artifactDeleteTool);
  const skillHandle = createSkillTool();
  host.setSkillToolHandle(skillHandle);
  host.toolRegistry.register(skillHandle.tool);
  host.setLspManager(new LspManager(host.config.lsp?.servers));
  host.toolRegistry.register(
    makeLspNavigateTool(
      () => host.lspManager,
      () => host.cwd,
    ),
  );
  host.toolRegistry.register(task);
  host.toolRegistry.register(taskTeam);
  host.toolRegistry.register(taskBatch);
  host.toolRegistry.register(plan);
  // When deferredWire is on (default with code_mode), plugin discovery goes
  // through code_mode.tools.* — skip competing plugin meta-tools. The `mcp`
  // meta stays registered (and self-declares direct exposure) so prompts/resources
  // remain reachable without per-item FC tools.
  const deferredWire = host.config.codeMode?.enabled !== false && host.config.codeMode?.deferredWire !== false;
  const hasMcp = Object.values(host.config.mcpServers ?? {}).some((c) => c && !c.disabled);
  if (hasMcp) {
    host.toolRegistry.register(
      makeMcpMetaTool(
        () => host.toolRegistry,
        () => host.introspection.getMcpManager?.() ?? null,
      ),
    );
  }
  // `tool_catalog` for plugin tools under lazy discovery — only when not
  // using code_mode deferred wire (which replaces this path).
  const pluginDiscovery = host.config.pluginToolDiscovery ?? "eager";
  if (!deferredWire && (pluginDiscovery === "lazy" || pluginDiscovery === "auto")) {
    host.toolRegistry.register(
      makeToolCatalogTool(
        () => host.toolRegistry,
        (t) => t.source === "plugin",
      ),
    );
  }
  return { memoryWrite, plan, task, taskTeam, taskBatch };
}

function wireMemorySinkAndPlan(host: BuiltinHost, memoryWrite: typeof memoryWriteTool, plan: typeof planTool): void {
  // Wire the memory sink (MEMORY.md + progressive index/topic mirror).
  memoryWrite.sink = new FileMemorySink(host.cwd, {
    autoMemory: host.config.autoMemoryEnabled === false ? false : { enabled: true },
    redactPatterns: host.redactPatterns,
  });

  // Plan-file persistence for `plan` action=done.
  plan.writePlan = async (summary, steps) => {
    const pf = await writePlanFile(host.cwd, host.id, summary, steps, {
      plansDirectory: host.config.plansDirectory,
      status: "pending",
    });
    host.setLastPlanSlug(pf.slug);
    return pf.path;
  };
  plan.currentPlan = () => extractPlan(host.events);
  plan.currentMode = () => host.mode;
}

// Wire the subagent runner so `task` works. "explore" agents are
// read-only; "worker" agents additionally get write + bash tools.
function createSubagentWiring(
  host: BuiltinHost,
  task: typeof taskTool,
  extraTaskTools: ReadonlyArray<TaskToolWiring>,
  codeModeRefs: CodeModeRuntimeRefs,
): void {
  const treeCostBudget = host.config.subagentTreeMaxCostUSD;
  const treeCostLedger = typeof treeCostBudget === "number" && treeCostBudget > 0 ? createTreeCostLedger(treeCostBudget) : undefined;
  if (treeCostLedger) host.setTreeCostLedger(treeCostLedger);
  const subagentAdmission = new SubagentAdmission({
    maxDepth: host.config.subagentMaxDepth,
    maxThreads: host.config.subagentMaxThreads,
    maxTotal: host.config.subagentMaxTotal,
    ...(treeCostLedger ? { treeCostLedger } : {}),
  });
  host.setSubagentAdmission(subagentAdmission);
  codeModeRefs.subagentAdmission = subagentAdmission;
  const runner = createSubagentRunner({
    cwd: host.cwd,
    config: host.config,
    model: host.model,
    ...(treeCostLedger ? { treeCostLedger } : {}),
    getEndpoint: () => ({ config: host.config, model: host.model }),
    permissions: host.permissionEngine,
    onPermissionRequest: host.onPermissionRequest,
    onAskUser: host.onAskUser,
    getSandbox: () => host.sandboxResolution,
    expandSandboxWritable: (dir, opts) => host.sandbox.expandWritablePath(dir, opts).then(() => undefined),
    getDeliveryRoots: () => [...host.deliveryRoots],
    addDeliveryRoot: (dir) => host.sandbox.addDeliveryRoot(dir),
    scratchDir: () => scratchDir(host.cwd, host.id),
    projectStateDir: () => projectStatePath(host.cwd),
    getArtifacts: () => host.artifacts,
    // Model-visible history for a `context: "fork"` sub-agent — the same
    // post-compaction working set the model itself sees.
    getParentEvents: () => host.history.getEvents(),
    getParentStaticPrefix: () => host.systemPromptCache?.staticPrefix,
    buildSystemPrompt: (req) => buildSystemPrompt(req),
    buildToolRegistry: (agentType) =>
      buildSubagentToolRegistry(agentType, {
        getManager: () => host.lspManager,
        getCwd: () => host.cwd,
      }),
    hooks: host.hooks,
    resolveCustomAgent: async (name) => host.customAgents.get(name),
    postWrite: host.postWrite,
  });
  codeModeRefs.codeModeRunner = runner;
  // Per-sub-agent wall-clock budget (optional). Enforced by the task tools'
  // shared semaphore so a stuck worker can't starve a parallel fan-out.
  const detachedContext: NonNullable<(typeof taskTool)["detachedContext"]> = {
    enabled: true,
    treeCostLedger: host.treeCostLedger,
    stateDir: projectStatePath(host.cwd),
    endpoint: () =>
      // Frozen at SPAWN time, not construction: setEndpoint/setModel replace
      // host.config wholesale on every switch, so this read is byte-identical
      // to the resolution the parent's own provider is using — preset
      // re-flattening would diverge from runtime endpoint edits.
      snapshotDetachedEndpoint(host.config, host.activeProviderId),
    permissionMode: () => host.permissionEngine.getMode(),
    permissionRules: [],
    permissionRuleBuckets: () => {
      const snap = host.permissionEngine.sessionRuleSnapshot();
      // Unattended-scoped grants: deterministic approvals a
      // user saves for background agents only — never widen the interactive
      // surface. Frozen into the spec at spawn like every other session rule.
      const extra = host.config.permissions?.unattendedAllow ?? [];
      return extra.length ? { ...snap, allow: [...snap.allow, ...extra] } : snap;
    },
    sandboxSnapshot: { ...host.sandboxResolution },
    deliveryRoots: () => [...host.deliveryRoots],
    artifactStoreDir: host.artifacts?.rootDir,
    scratchDir: scratchDir(host.cwd, host.id),
    projectStateDir: projectStatePath(host.cwd),
    forkEvents: () => host.history.getEvents(),
    parentStaticPrefix: () => host.systemPromptCache?.staticPrefix,
    timeoutMs: host.config.subagentTimeoutMs,
    maxCostUSD: host.config.subagentMaxCostUSD,
  };
  const runSeqState: { value: number } = { value: task._runSeq ?? 0 };
  for (const tool of [task, ...extraTaskTools] as TaskToolWiring[]) {
    tool.runner = runner;
    tool.admission = subagentAdmission;
    tool.detachedContext = detachedContext;
    tool.subagentTimeoutMs = host.config.subagentTimeoutMs;
    tool.runSeqState = runSeqState;
    tool.backgroundRegistry = host.backgroundSubagents;
    // Scale knobs for large fan-out (config-overridable, conservative defaults):
    // nesting depth, concurrent threads, and a total-spawn cap that bounds the
    // whole run regardless of tree shape. See tools/task.ts for the guards.
    if (typeof host.config.subagentMaxDepth === "number") tool.maxDepth = host.config.subagentMaxDepth;
    if (typeof host.config.subagentMaxThreads === "number") tool.maxThreads = host.config.subagentMaxThreads;
    if (typeof host.config.subagentMaxTotal === "number") tool.maxTotal = host.config.subagentMaxTotal;
  }
  host.backgroundSubagents.onCompletion((meta) => {
    host.deliverBackgroundCompletion(meta);
  });

  host.wireHookResolvers(runner);
}
// ---------------------------------------------------------------------------
// Endpoint-gated media tools: mid-session hot sync
// ---------------------------------------------------------------------------

type MediaGenToolDef = ToolDef & { config?: ImageGenConfig | undefined };

/** Shallow equality on the endpoint-relevant fields — a re-register with an
 * identical config must not churn the registry (stable wire, stable cache). */
function sameMediaGenConfig(a: ImageGenConfig | undefined, b: ImageGenConfig | undefined): boolean {
  if (!a || !b) return false;
  return a.baseURL === b.baseURL && a.apiKey === b.apiKey && a.model === b.model && a.enabled === b.enabled;
}

function syncOneMediaGenTool(
  host: { config: CodepilotConfig; toolRegistry: ToolRegistry },
  tool: MediaGenToolDef,
  cfg: ImageGenConfig | undefined,
  endpointPresent: boolean,
): boolean {
  const name = tool.name;
  const existing = host.toolRegistry.get(name) as MediaGenToolDef | undefined;
  if (!endpointPresent) {
    // The endpoint went away (key removed, `enabled: false`): the schema
    // leaves the wire on the next turn — keeping a dead schema visible is how
    // the model ends up calling a tool that can only fail.
    if (existing) {
      host.toolRegistry.unregister(name);
      return true;
    }
    return false;
  }
  if (existing && sameMediaGenConfig(existing.config, cfg)) return false;
  const copy: MediaGenToolDef = Object.assign({}, tool, { config: cfg });
  host.toolRegistry.register(copy);
  return true;
}

/**
 * Reconcile the image_gen / video_gen registrations with the CURRENT config
 * snapshot. A user who configures an endpoint mid-session (settings RPC or a
 * direct config.json edit) gains the tool in the running session without a
 * restart. The re-sync is idempotent, cheap, and must only run while no turn
 * is executing (prompt admission / reload): the per-turn registry snapshot
 * isolates any in-flight run either way. Returns true when the surface changed.
 */
export function syncMediaGenTools(host: { config: CodepilotConfig; toolRegistry: ToolRegistry }): boolean {
  const image = syncOneMediaGenTool(host, imageGenTool as MediaGenToolDef, host.config.imageGen, resolveImageEndpoint(host.config.imageGen) !== null);
  const video = syncOneMediaGenTool(host, videoGenTool, host.config.videoGen, resolveVideoEndpoint(host.config.videoGen) !== null);
  return image || video;
}

/**
 * Re-read the file-backed config and reconcile the endpoint-gated media
 * tools against it — the prompt-admission hot path. Only the two media keys
 * are copied onto the live config: endpoint/provider keys are session-owned
 * (setEndpoint replaces them wholesale) and everything else hot-reloads
 * through `/reload`, while imageGen/videoGen have no other live channel.
 * Throws when the config file is unparseable — callers fail-soft.
 */
export async function reloadMediaGenTools(host: {
  cwd: string;
  config: CodepilotConfig;
  setConfig(value: CodepilotConfig): void;
  toolRegistry: ToolRegistry;
}): Promise<boolean> {
  const fresh = await loadConfig(host.cwd);
  host.setConfig({
    ...host.config,
    imageGen: fresh.imageGen,
    videoGen: fresh.videoGen,
  });
  return syncMediaGenTools(host);
}

/** Always-on builtins a default session registers. Opt-in tools stay out
 * because initialize runs before a session config is known. */
export function defaultBuiltinToolNames(): string[] {
  return [
    bashTool.name,
    bashOutputTool.name,
    bashKillTool.name,
    writeStdinTool.name,
    notebookEditTool.name,
    webFetchTool.name,
    webSearchTool.name,
    readFileTool.name,
    readImageTool.name,
    writeFileTool.name,
    editFileTool.name,
    applyPatchTool.name,
    "code_mode",
    apiRequestTool.name,
    diagnosticsTool.name,
    globTool.name,
    grepTool.name,
    lsTool.name,
    readArtifactTool.name,
    askUserQuestionTool.name,
    startNewTaskTool.name,
    suggestModeTool.name,
    goalTool.name,
    memoryWriteTool.name,
    scheduleTool.name,
    sessionSearchTool.name,
    sessionReadTool.name,
    artifactCreateTool.name,
    artifactUpdateTool.name,
    artifactListTool.name,
    artifactDeleteTool.name,
    "skill",
    "lsp_navigate",
    taskTool.name,
    taskBatchTool.name,
    taskTeamTool.name,
    planTool.name,
  ];
}

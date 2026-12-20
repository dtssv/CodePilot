// Session built-in tool registration. Extracted from Session so the wiring
// table stays testable and session.ts does not own every tool import.

import { extractPlan } from "@codepilot/context/compaction.js";
import { buildSystemPrompt } from "@codepilot/system-prompt/index.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import { FileMemorySink } from "@codepilot/memory/memory.js";
import type { RedactionPattern } from "@codepilot/trust/redact.js";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { createSubagentRunner } from "../subagent/subagent.js";
import { createTreeCostLedger } from "@codepilot/subagent/subagentCostLedger.js";
import { snapshotDetachedEndpoint } from "@codepilot/subagent/detachedSpec.js";
import { writePlanFile } from "@codepilot/subagent/plans.js";
import type { CustomAgent } from "@codepilot/skills/customAgents.js";
import { createSkillTool, type SkillToolHandle } from "@codepilot/tools/skill.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";
import { makeLspNavigateTool } from "@codepilot/tools/lsp_navigate.js";
import type { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { apiRequestTool } from "@codepilot/tools/api_request.js";
import {
  bashTool,
  bashOutputTool,
  bashKillTool,
  writeStdinTool,
  notebookEditTool,
  webFetchTool,
  webSearchTool,
  imageGenTool,
  videoGenTool,
  resolveImageEndpoint,
  resolveVideoEndpoint,
  readFileTool,
  readImageTool,
  writeFileTool,
  editFileTool,
  applyPatchTool,
  makeCodeModeTool,
  harnessBridgeTool,
  diagnosticsTool,
  globTool,
  grepTool,
  lsTool,
  planTool,
  memoryWriteTool,
  scheduleTool,
  sessionSearchTool,
  sessionReadTool,
  readArtifactTool,
  artifactCreateTool,
  artifactUpdateTool,
  artifactListTool,
  artifactDeleteTool,
  taskTool,
  askUserQuestionTool,
  startNewTaskTool,
  suggestModeTool,
  goalTool,
  makeMcpMetaTool,
  makeToolCatalogTool,
  type BackgroundSubagentMeta,
  type BackgroundSubagentRegistry,
} from "../tools/index.js";
import type { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { ImageGenConfig } from "@codepilot/contracts/web.js";
import { loadConfig } from "../config/load.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { SessionOptions } from "@codepilot/contracts/session.js";
import { LspManager } from "@codepilot/workspace/lsp.js";
import type { PostWrite } from "@codepilot/workspace/postWrite.js";
import { projectStatePath, scratchDir } from "@codepilot/paths/projectState.js";
import { BrowserSessionManager } from "@codepilot/browser/manager.js";
import { readCookieJar } from "./browserLoginState.js";
import { createBrowserTools } from "@codepilot/browser/tools.js";
import { createDefaultBackendFactory } from "@codepilot/browser/factory.js";
import { browserHostChannel } from "../browserHostRegistry.js";

export type BuiltinHost = {
  /** Live prompt cache — sub-agent prompts reuse the assembled static prefix
   * verbatim as their byte head (prefix-cache sharing across a fan-out). */
  systemPromptCache?: { staticPrefix: string } | null;
  sandbox: Pick<import("./sessionDomains.js").SessionSandboxDomain, "expandWritablePath" | "addDeliveryRoot">;
  history: Pick<import("./sessionDomains.js").SessionHistoryDomain, "getEvents">;
  toolRegistry: ToolRegistry;
  config: CodepilotConfig;
  /** Active provider preset id when the session switched via useProvider —
   * detached endpoint snapshots carry it so the child re-flattens the same
   * preset (apiKey/headers) after reloading config. */
  activeProviderId?: string;
  cwd: string;
  id: string;
  mode: AgentMode;
  model: string;
  events: Event[];
  autoAcceptModeSuggestions: boolean;
  onGoalRequest?: SessionOptions["onGoalRequest"];
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionResolution>;
  onAskUser?: SessionOptions["onAskUser"];
  permissionEngine: PermissionEngine;
  sandboxResolution: ResolvedSandbox;
  deliveryRoots: string[];
  artifacts: ArtifactStore;
  customAgents: Map<string, CustomAgent>;
  postWrite: PostWrite;
  hooks: HookEngine;
  redactPatterns: readonly RedactionPattern[];
  backgroundSubagents: BackgroundSubagentRegistry;
  skillToolHandle: SkillToolHandle | null;
  lspManager: LspManager | null;
  browserManager: import("@codepilot/browser/manager.js").BrowserSessionManager | null;
  lastPlanSlug: string | null;
  treeCostLedger?: import("@codepilot/subagent/subagentCostLedger.js").TreeCostLedger;
  /** Live MCP manager (null until startup finishes / when none configured). */
  introspection: Pick<import("./sessionDomains.js").SessionIntrospectionDomain, "getMcpManager">;
  compaction: { clearWorkingContext(reason?: string): Promise<boolean> };
  getEvents(): Event[];
  deliverBackgroundCompletion(meta: BackgroundSubagentMeta): void;
  wireHookResolvers(subagentRunner: ReturnType<typeof createSubagentRunner> | undefined): void;
};

export function registerSessionBuiltins(host: BuiltinHost): void {
  host.toolRegistry.register(bashTool);
  host.toolRegistry.register(bashOutputTool);
  host.toolRegistry.register(bashKillTool);
  host.toolRegistry.register(writeStdinTool);
  host.toolRegistry.register(notebookEditTool);
  host.toolRegistry.register(webFetchTool);
  host.toolRegistry.register(webSearchTool);
  // browser_* tools are opt-in end to end: no registration unless the config
  // enables the feature, so a disabled browser can never launch a process.
  if (host.config.browser?.enabled) {
    if (!host.browserManager) {
      host.browserManager = new BrowserSessionManager({
        backendFactory: createDefaultBackendFactory(host.config.browser, {
          desktopChannel: () => browserHostChannel(host.id),
        }),
        seedCookies: () => readCookieJar(),
      });
    }
    for (const tool of createBrowserTools({
      manager: host.browserManager,
      getConfig: () => host.config.browser,
    })) {
      host.toolRegistry.register(tool);
    }
  }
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
  let codeModeRunner: ReturnType<typeof createSubagentRunner> | undefined;
  if (host.config.codeMode?.enabled !== false) {
    host.toolRegistry.register(
      makeCodeModeTool(() => host.toolRegistry, {
        getRunner: () => codeModeRunner,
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

 // The tools below carry per-session wiring (sink, plan file, sub-agent
 // runner). The exported objects are module singletons shared by every
 // session in the process, so each session registers its own copy —
 // mutating the shared one let the newest session's runner (its endpoint,
 // cwd and transcript) serve every other session's `task` calls.
  const memoryWrite = { ...memoryWriteTool };
  const plan = { ...planTool };
  const task = { ...taskTool };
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
    return await host.onGoalRequest({
      objective,
      ...(maxRounds ? { maxRounds } : {}),
      ...(reason ? { reason } : {}),
    });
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
  host.skillToolHandle = skillHandle;
  host.toolRegistry.register(skillHandle.tool);
  host.lspManager = new LspManager(host.config.lsp?.servers);
  host.toolRegistry.register(
    makeLspNavigateTool(() => host.lspManager, () => host.cwd),
  );
  host.toolRegistry.register(task);
  host.toolRegistry.register(plan);
  // When deferredWire is on (default with code_mode), plugin discovery goes
  // through code_mode.tools.* — skip competing plugin meta-tools. The `mcp`
  // meta stays registered (and self-declares direct exposure) so prompts/resources
  // remain reachable without per-item FC tools.
  const deferredWire =
    host.config.codeMode?.enabled !== false &&
    host.config.codeMode?.deferredWire !== false;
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
  if (
    !deferredWire &&
    (pluginDiscovery === "lazy" || pluginDiscovery === "auto")
  ) {
    host.toolRegistry.register(
      makeToolCatalogTool(() => host.toolRegistry, (t) => t.source === "plugin"),
    );
  }

 // Wire the memory sink (MEMORY.md + progressive index/topic mirror).
  memoryWrite.sink = new FileMemorySink(host.cwd, {
    autoMemory:
      host.config.autoMemoryEnabled === false ? false : { enabled: true },
    redactPatterns: host.redactPatterns,
  });

 // Plan-file persistence for `plan` action=done.
  plan.writePlan = async (summary, steps) => {
    const pf = await writePlanFile(host.cwd, host.id, summary, steps, {
      plansDirectory: host.config.plansDirectory,
      status: "pending",
    });
    host.lastPlanSlug = pf.slug;
    return pf.path;
  };
  plan.currentPlan = () => extractPlan(host.events);
  plan.currentMode = () => host.mode;

 // Wire the subagent runner so `task` works. "explore" agents are
 // read-only; "worker" agents additionally get write + bash tools.
  const treeCostBudget = host.config.subagentTreeMaxCostUSD;
  const treeCostLedger =
    typeof treeCostBudget === "number" && treeCostBudget > 0
      ? createTreeCostLedger(treeCostBudget)
      : undefined;
  if (treeCostLedger) host.treeCostLedger = treeCostLedger;
  task.runner = codeModeRunner = createSubagentRunner({
    cwd: host.cwd,
    config: host.config,
    model: host.model,
    ...(treeCostLedger ? { treeCostLedger } : {}),
    getEndpoint: () => ({ config: host.config, model: host.model }),
    permissions: host.permissionEngine,
    onPermissionRequest: host.onPermissionRequest,
    onAskUser: host.onAskUser,
    getSandbox: () => host.sandboxResolution,
    expandSandboxWritable: (dir, opts) =>
      host.sandbox.expandWritablePath(dir, opts).then(() => undefined),
    getDeliveryRoots: () => host.deliveryRoots,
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
 // Per-sub-agent wall-clock budget (optional). Enforced by the task tool's
 // shared semaphore so a stuck worker can't starve a parallel fan-out.
  task.detachedContext = {
    enabled: true,
    treeCostLedger: host.treeCostLedger,
    stateDir: projectStatePath(host.cwd),
    endpoint: () =>
      // Frozen at SPAWN time, not construction: setEndpoint/setModel replace
      // host.config wholesale on every switch, so this read is byte-identical
      // to the resolution the parent's own provider is using — preset
      // re-flattening would diverge from runtime endpoint edits.
      snapshotDetachedEndpoint(host.config, host.activeProviderId),
    permissionMode: () => (host.config.permissionMode as "ask" | "auto" | "yolo" | undefined) ?? "ask",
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
    deliveryRoots: () => host.deliveryRoots,
    artifactStoreDir: host.artifacts?.rootDir,
    scratchDir: scratchDir(host.cwd, host.id),
    projectStateDir: projectStatePath(host.cwd),
    forkEvents: () => host.history.getEvents(),
    parentStaticPrefix: () => host.systemPromptCache?.staticPrefix,
    timeoutMs: host.config.subagentTimeoutMs,
    maxCostUSD: host.config.subagentMaxCostUSD,
  };
  task.subagentTimeoutMs = host.config.subagentTimeoutMs;
 // Scale knobs for large fan-out (config-overridable, conservative defaults):
 // nesting depth, concurrent threads, and a total-spawn cap that bounds the
 // whole run regardless of tree shape. See tools/task.ts for the guards.
  if (typeof host.config.subagentMaxDepth === "number") task.maxDepth = host.config.subagentMaxDepth;
  if (typeof host.config.subagentMaxThreads === "number") task.maxThreads = host.config.subagentMaxThreads;
  if (typeof host.config.subagentMaxTotal === "number") task.maxTotal = host.config.subagentMaxTotal;
  // Background sub-agents (`run: "background"`): a per-session registry so a
  // dispatched job can be listed / waited / interrupted via task action=…,
  // and so its one-time completion summary is steered back to the parent.
  task.backgroundRegistry = host.backgroundSubagents;
  host.backgroundSubagents.onCompletion((meta) => {
    host.deliverBackgroundCompletion(meta);
  });

  host.wireHookResolvers(task.runner);
}
// ---------------------------------------------------------------------------
// Endpoint-gated media tools: mid-session hot sync
// ---------------------------------------------------------------------------

type MediaGenToolDef = ToolDef & { config?: ImageGenConfig };

/** Shallow equality on the endpoint-relevant fields — a re-register with an
 * identical config must not churn the registry (stable wire, stable cache). */
function sameMediaGenConfig(a: ImageGenConfig | undefined, b: ImageGenConfig | undefined): boolean {
  if (!a || !b) return false;
  return (
    a.baseURL === b.baseURL &&
    a.apiKey === b.apiKey &&
    a.model === b.model &&
    a.enabled === b.enabled
  );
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
 * snapshot. Registration used to happen once at construction: a user who
 * configured the endpoint mid-session (settings RPC or a direct config.json
 * edit) never gained the tool in the running session — the model then went
 * hunting for the key in config files instead (2026-12-10 incident). The
 * re-sync is idempotent, cheap, and must only run while no turn is executing
 * (prompt admission / reload): the per-turn registry snapshot isolates any
 * in-flight run either way. Returns true when the surface changed.
 */
export function syncMediaGenTools(host: {
  config: CodepilotConfig;
  toolRegistry: ToolRegistry;
}): boolean {
  const image = syncOneMediaGenTool(
    host,
    imageGenTool as MediaGenToolDef,
    host.config.imageGen,
    resolveImageEndpoint(host.config.imageGen) !== null,
  );
  const video = syncOneMediaGenTool(
    host,
    videoGenTool,
    host.config.videoGen,
    resolveVideoEndpoint(host.config.videoGen) !== null,
  );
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
  toolRegistry: ToolRegistry;
}): Promise<boolean> {
  const fresh = await loadConfig(host.cwd);
  host.config = { ...host.config, imageGen: fresh.imageGen, videoGen: fresh.videoGen };
  return syncMediaGenTools(host);
}

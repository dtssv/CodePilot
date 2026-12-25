// Session system-prompt rebuild: assembly of the static prefix, stable
// context and volatile tail from live session state (memory, skills, plan,
// sandbox posture, tool surface, checkpoints). The volatile scope exists so
// mid-session grants refresh the tail without rewriting the prompt-cache
// prefix.

import { decideLazyMcp, listAdvertisedToolNames, rememberAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { extractPlan } from "@codepilot/context/compaction.js";
import { type AutoMemoryConfig, loadAutoMemoryPromptStub } from "@codepilot/memory/autoMemory.js";
import { readMemory, readProjectInstructions, summariseMemory } from "@codepilot/memory/memory.js";
import { loadPathRules, partitionPathRules, renderPathRules, renderPullableRulesIndex } from "@codepilot/memory/pathRules.js";
import {
  buildSandboxUnavailable,
  detectSandboxEnforcement,
  formatSandboxOffNote,
  formatSandboxPromptNote,
  shellEnvironmentNote,
} from "@codepilot/sandbox/sandbox.js";
import { sandboxUnavailableNow } from "@codepilot/sandbox/sessionBind.js";
import { renderCustomAgentsBlock } from "@codepilot/skills/customAgents.js";
import { buildSystemPrompt, refreshVolatileSystemPrompt } from "@codepilot/system-prompt/index.js";
import { evaluatePluginPromptSections } from "@codepilot/plugins/promptSectionEval.js";
import { capabilitiesForModel, lookupContextWindow } from "@codepilot/context/tokens.js";
import { projectStatePath, scratchDir } from "@codepilot/paths/projectState.js";
import { effectiveReplayPolicy } from "@codepilot/toolkernel/types.js";
import { resolveDeferredWire } from "@codepilot/toolkernel/wirePolicy.js";
import {
  interruptedClaimResumeNote,
  summarizeInterruptedToolCheckpoint,
} from "./session-claims.js";
import { readCheckpoint, summariseCheckpointForPrompt } from "@codepilot/context/checkpoints.js";
import type { PersistHost } from "./session-rehydrate.js";

/** Scope for {@link sessionRebuildSystemPrompt}.
 * - `full` — rebuild staticPrefix + stableContext + volatile (model/tools/
 *   memory/skills/git snapshot). Busts the cached system prefix when those
 *   inputs change.
 * - `volatile` — reuse cached static+stable; refresh only the trailing tail
 *   (permission / sandbox notes / delivery / plan / mode guidance). Prefer
 *   this for mid-session grants and end-of-turn refreshes so a git checkout
 *   or memory re-read cannot rewrite the prompt-cache prefix. */
type SystemPromptRebuildScope = "full" | "volatile";


function spTimer(): (phase: string) => void {
  const enabled = process.env.CODEPILOT_SESSION_TIMING === "1";
  let last = performance.now();
  const t0 = last;
  const marks: string[] = [];
  return (phase: string) => {
    if (!enabled) return;
    const now = performance.now();
    marks.push(`${phase}=${(now - last).toFixed(0)}`);
    last = now;
    if (phase === "sp-done") {
      process.stderr.write(`[sp-timing] total=${(now - t0).toFixed(0)}ms ${marks.join(" ")}
`);
    }
  };
}

export async function sessionRebuildSystemPrompt(
  host: PersistHost,
  opts: { scope?: SystemPromptRebuildScope } = {},
): Promise<void> {
  const scope = opts.scope ?? "full";
  const prev = host.systemPromptCache;
  if (
    scope === "volatile" &&
    prev?.staticPrefix &&
    prev.stableContext
  ) {
    host.systemPromptCache = await refreshVolatileSystemPrompt(
      { staticPrefix: prev.staticPrefix, stableContext: prev.stableContext },
      {
        cwd: host.cwd,
        sessionId: host.id,
        language: host.config.language,
        hostSurface: host.hostSurface,
        memory: {},
        plan: extractPlan(host.events),
        toolNames: [],
        deliveryRoots: host.deliveryRoots,
        sessionNotes: await buildSessionNotes(host),
        pathScopedRules: activePathRulesNote(host),
        mcpInstructions: host.mcp?.listAllInstructions() ?? [],
        model: host.model,
        provider: host.config.provider ?? "anthropic",
        mode: host.mode,
        permissionMode: host.permissionEngine.getMode(),
        outputStyle: host.outputStyle,
      },
    );
    return;
  }

  const mark = spTimer();
  const memory = summariseMemory(await readMemory(host.cwd));
  mark("memory");
 // Workspace instruction files are the repo's rules: injected verbatim
 // (byte-capped), unlike the agent-written MEMORY.md notes in memory.project,
 // which only advertise their headings.
  const instructions = await readProjectInstructions(host.cwd, {
    walkToHome: host.config.memory?.walkToHome === true,
    maxBytes: host.config.memory?.instructionsMaxBytes,
  });
  if (instructions) memory.instructions = instructions;
  mark("instructions");
 // Progressive memory: prompt gets a fixed-size stub (dir + counts), not the
 // growing MEMORY.md bullet wall. Full index stays on disk; relevant topic
 // bodies arrive via query-time recall / read_file.
  const autoCfg: AutoMemoryConfig = { enabled: host.config.autoMemoryEnabled !== false };
  const autoStub = await loadAutoMemoryPromptStub(host.cwd, autoCfg);
  if (autoStub) {
    memory.progressive = autoStub;
  }
  mark("automem");
  const plan = extractPlan(host.events);
 // The system prompt advertises exactly the tool set the provider request
 // will carry this turn — the same filter chain (mode → lazy MCP → lazy plugin
 // → toolExposure + editTool) as buildProviderToolDefs — so the model never expects a tool
 // the request omits, and under lazy discovery it sees the `mcp` / `tool_catalog`
 // meta-tool rather than the individual schemas.
  const mcpCount = host.toolRegistry.all().filter((t) => t.source === "mcp").length;
  const lazyMcp = decideLazyMcp(
    mcpCount,
    host.config.mcpToolDiscovery,
    host.config.mcpLazyThreshold,
  );
  const pluginCount = host.toolRegistry.all().filter((t) => t.source === "plugin").length;
  const lazyPlugin = decideLazyMcp(
    pluginCount,
    host.config.pluginToolDiscovery ?? "eager",
    host.config.pluginLazyThreshold,
  );
  const toolNames = listAdvertisedToolNames(host.toolRegistry, host.mode, {
    lazyMcp,
    lazyPlugin,
    model: host.model,
    toolExposure: host.config.toolExposure,
    editTool: host.config.editTool,
    previouslyAdvertised: host.advertisedToolNames,
    activatedToolNames: host.activatedToolNames,
    deferredWire: resolveDeferredWire(host.config),
  });
  rememberAdvertisedToolNames(host.advertisedToolNames, toolNames);
  const sessionNotes = await buildSessionNotes(host);
  mark("notes");
  // Plugin-contributed sections resolve here, once per full build: static
  // text passes through, dynamicModule renders in-process under its budget.
  // Evaluation failures omit the section — prompt assembly must not fail
  // because a plugin did.
  const additionalSections = host.config.promptSections
    ? await evaluatePluginPromptSections(host.config.promptSections, {
        cwd: host.cwd,
        toolNames,
      })
    : undefined;
  mark("sections");
  host.systemPromptCache = await buildSystemPrompt({
    cwd: host.cwd,
    sessionId: host.id,
    language: host.config.language,
    hostSurface: host.hostSurface,
    memory,
    plan,
    toolNames,
    skills: host.discoveredSkills,
    mcpInstructions: host.mcp?.listAllInstructions() ?? [],
    scratchDir: scratchDir(host.cwd, host.id),
    projectStateDir: projectStatePath(host.cwd),
    deliveryRoots: host.deliveryRoots,
    extra: host.systemPromptExtra ?? "",
    sessionNotes,
    shellEnvironment: await shellEnvironmentNote(host.config.shellPath),
    pathScopedRules: activePathRulesNote(host),
    model: host.model,
    provider: host.config.provider ?? "anthropic",
    // Capability-declared model instructions: the ref keys into the config's
    // template map; an unresolvable ref contributes nothing rather than
    // failing prompt assembly on the session hot path.
    modelInstructions: (() => {
      const ref = capabilitiesForModel(host.config, host.model)?.instructionsRef;
      if (!ref) return undefined;
      return (host.config as { instructionsTemplates?: Record<string, string> })
        .instructionsTemplates?.[ref];
    })(),
    contextWindow: host.config.contextWindow ??
      lookupContextWindow(host.model, undefined, capabilitiesForModel(host.config, host.model)).contextWindow,
    mode: host.mode,
    permissionMode: host.permissionEngine.getMode(),
    outputStyle: host.outputStyle,
    ...(additionalSections !== undefined && additionalSections.length > 0 ? { additionalSections } : {}),
    // SystemPromptSection adjudication: the hook chain rewrites or deletes
    // materialized sections before they join the static prefix. Only the
    // full build carries the seam — volatile refresh reuses the already-
    // adjudicated prefix, which is what keeps it cache-stable.
    sectionAdjudicator: (input) =>
      host.hooks.runSystemPromptSection({
        event: "SystemPromptSection",
        section: input.section,
        order: input.order,
        text: input.text,
        toolNames: input.toolNames,
        cwd: input.cwd,
      }),
  });
  mark("build");
  mark("sp-done");
}

/** Sandbox / resume / custom-agent notes for the volatile `<session_notes>` tail. */
async function buildSessionNotes(host: PersistHost): Promise<string> {
  // Sandbox posture: lean mode/network + extras (while granted) → sessionNotes.
  // Permission + delivery_roots ride `<runtime>` so mid-session grants / mode
  // flips only rewrite the volatile tail, not the cached stableContext.
  const sb = host.sandboxResolution;
  const probed = detectSandboxEnforcement();
  const unavailable = sandboxUnavailableNow(host);
  const sandboxNote =
    sb.mode === "off"
      ? formatSandboxOffNote({ backend: probed.backend, configuredShell: host.config.shellPath })
      : formatSandboxPromptNote({
          mode: sb.mode,
          network: sb.network,
          networkMode: sb.networkPolicy.mode,
          proxyAllowCount: sb.networkPolicy.allow.length,
          proxyEnforcement: sb.proxyEnforcement,
          extraWritablePaths: sb.writablePaths,
          tmpWrite: sb.tmpWrite,
          privateTmpDir: sb.privateTmpDir,
          backend: probed.backend,
          enforcement: unavailable ? "unavailable" : probed.enforcement,
          missing: unavailable ? ["os-sandbox"] : probed.missing,
          unavailableHint: unavailable
            ? buildSandboxUnavailable().hint
            : undefined,
        });
  const customAgentsBlock = renderCustomAgentsBlock(host.customAgents);
  const checkpoint = await readCheckpoint(host.cwd, host.id);
  let resumeNote = checkpoint
    ? `\n\n${summariseCheckpointForPrompt(checkpoint)}`
    : "";
  // One-shot recovery only for a true crash/restart (stale running status).
  // A normal text-only turn end is not an interrupt — do not inject this.
  if (host.resumedFromInterrupt) {
    const cp = summarizeInterruptedToolCheckpoint(host.events, (name) =>
      effectiveReplayPolicy(host.toolRegistry.get(name)),
    );
    resumeNote += `\n\n${interruptedClaimResumeNote(host.interruptedRecovery?.claim, cp)}`;
  }
  // Project bootstrap stays in cached `extra`. Sandbox / resume / custom
  // agents are session-variant → `sessionNotes` (volatile).
  return [
    customAgentsBlock,
    resumeNote.trim(),
    sandboxNote,
  ]
    .filter((s) => s && s.trim().length > 0)
    .join("\n\n");
}


/** Active path-scoped rules for this turn: project rules whose globs match
 * the session's touched-path set, rendered for the volatile tail. Always-on
 * rules (no paths frontmatter) ride here too — they are constant per project,
 * but the volatile placement keeps every rule in one audit-visible section
 * and costs nothing: the tail already carries the session clock. */
function activePathRulesNote(host: PersistHost): string {
  const rules = loadPathRules(host.cwd);
  if (rules.length === 0) return "";
  const { active, pullable } = partitionPathRules(rules, host.touchedPaths);
  // One audit-visible section: resident bodies first, then the on-demand
  // index — the model sees both the active guidance and what it can pull.
  return [renderPathRules(active), renderPullableRulesIndex(pullable)]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

type ClockHost = {
  systemPromptCache: {
    staticPrefix: string;
    dynamicSuffix: string;
    full: string;
    stableContext?: string;
    volatileSuffix?: string;
  } | null;
};

/** Re-stamp the wall clock inside the cached volatile suffix (and the full
 * prompt derived from it) without touching the stable prefix — the cache key
 * for the provider's prompt cache must not move. No-op when the cache predates
 * clock stamping. */
export function refreshRuntimeClockImpl(host: ClockHost, now: string): void {
  const cache = host.systemPromptCache;
  if (!cache?.volatileSuffix) return;
  if (!/(^|\n)now: /.test(cache.volatileSuffix)) return;
  const stamp = (text: string): string =>
    text.replace(/(^|\n)now: [^\n]*/g, `$1now: ${now}`);
  const volatileSuffix = stamp(cache.volatileSuffix);
  if (volatileSuffix === cache.volatileSuffix) return;
  host.systemPromptCache = {
    ...cache,
    volatileSuffix,
    full: stamp(cache.full),
  };
}

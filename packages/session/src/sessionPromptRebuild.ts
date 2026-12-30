// Session system-prompt rebuild: assembly of the static prefix, stable
// context and volatile tail from live session state (memory, skills, plan,
// sandbox posture, tool surface). The volatile scope exists so mid-session
// grants refresh the tail without rewriting the prompt-cache prefix.
//
// Volatile channels are hashed into durable `context_injection` events; the
// provider wire always carries the frozen render of that log (reload/fork
// consistent). The agent loop's `<progress>` tool-call ledger is deliberately
// a separate per-step transient `<runtime_context>` event: it changes between
// provider steps inside one turn, so it is regenerated from the event log at
// each step rather than persisted as a session prompt-injection channel.

import { decideLazyMcp, listAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { extractPlan } from "@codepilot/context/compaction.js";
import { capabilitiesForModel } from "@codepilot/context/tokens.js";
import type { Event } from "@codepilot/contracts/events.js";
import { effectiveReplayPolicy } from "@codepilot/kernel/types.js";
import { resolveDeferredWire } from "@codepilot/kernel/wirePolicy.js";
import { type AutoMemoryConfig, loadAutoMemoryPromptStub } from "@codepilot/memory/autoMemory.js";
import { readMemory, readProjectInstructions, summariseMemory } from "@codepilot/memory/memory.js";
import { loadPathRulesDetailed, partitionPathRules, renderPathRules, renderPullableRulesIndex } from "@codepilot/memory/pathRules.js";
import { projectStatePath, scratchDir } from "@codepilot/platform/projectState.js";
import { evaluatePluginPromptSections } from "@codepilot/plugins/promptSectionEval.js";
import {
  buildSandboxUnavailable,
  detectSandboxEnforcement,
  formatSandboxOffNote,
  formatSandboxPromptNote,
  shellEnvironmentNote,
} from "@codepilot/sandbox/sandbox.js";
import { sandboxUnavailableNow } from "@codepilot/sandbox/sessionBind.js";
import { renderCustomAgentsBlock } from "@codepilot/skills/customAgents.js";
import {
  buildSystemPrompt,
  composeSystemPromptFull,
  diffVolatileInjections,
  hashVolatileText,
  latestInjectionHashes,
  refreshVolatileSystemPrompt,
  renderInjectedVolatile,
  resolveModelInstructions,
} from "@codepilot/system-prompt";
import { interruptedClaimResumeNote, summarizeInterruptedToolCheckpoint } from "./sessionClaims.js";
import type { PersistHost } from "./sessionRehydrate.js";
import { pathTriggeredSkillsNote } from "./skillPathTrigger.js";

function statedContextWindow(host: { config: { contextWindow?: number | undefined; provider?: string | undefined }; model?: string | undefined }): {
  contextWindow?: number | undefined;
} {
  if (typeof host.config.contextWindow === "number" && host.config.contextWindow > 0) {
    return { contextWindow: host.config.contextWindow };
  }
  const stated = capabilitiesForModel(host.config as Parameters<typeof capabilitiesForModel>[0], host.model)?.contextWindow;
  return stated != null ? { contextWindow: stated } : {};
}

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

export async function sessionRebuildSystemPrompt(host: PersistHost, opts: { scope?: SystemPromptRebuildScope | undefined } = {}): Promise<void> {
  const scope = opts.scope ?? "full";
  const prev = host.systemPromptCache;
  if (scope === "volatile" && prev?.staticPrefix && prev.stableContext) {
    host.setSystemPromptCache(
      await refreshVolatileSystemPrompt(
        {
          staticPrefix: prev.staticPrefix,
          stableContext: prev.stableContext,
          composition: (
            prev as {
              composition?: import("@codepilot/system-prompt/types.js").SystemPromptComposition | undefined;
            }
          ).composition,
        },
        {
          cwd: host.cwd,
          sessionId: host.id,
          language: host.config.language,
          hostSurface: host.hostSurface,
          memory: {},
          plan: extractPlan(host.events),
          toolNames: [],
          deliveryRoots: [...host.deliveryRoots],
          scratchDir: scratchDir(host.cwd, host.id),
          projectStateDir: projectStatePath(host.cwd),
          sessionNotes: await buildSessionNotes(host),
          pathScopedRules: activePathRulesNote(host),
          pathTriggeredSkills: pathTriggeredSkillsNote(host.id),
          skills: [...host.discoveredSkills],
          relevantMemories: host.pendingRelevantMemories ?? undefined,
          mcpInstructions: host.mcp?.listAllInstructions() ?? [],
          model: host.model,
          provider: host.config.provider ?? "anthropic",
          mode: host.mode,
          permissionMode: host.permissionEngine.getMode(),
          outputStyle: host.outputStyle,
        },
      ),
    );
    await persistVolatileInjections(host);
    return;
  }

  const mark = spTimer();
  // Progressive memory: prompt gets a fixed-size stub (dir + counts), not the
  // growing MEMORY.md bullet wall. Full index stays on disk; relevant topic
  // bodies arrive via query-time recall / read_file.
  const autoCfg: AutoMemoryConfig = {
    enabled: host.config.autoMemoryEnabled !== false,
  };
  // Workspace instruction files are the repo's rules: injected verbatim
  // (byte-capped), unlike the agent-written MEMORY.md notes in memory.project,
  // which only advertise their headings. All three reads are independent.
  const [rawMemory, instructions, autoStub] = await Promise.all([
    readMemory(host.cwd),
    readProjectInstructions(host.cwd, {
      walkToHome: host.config.memory?.walkToHome === true,
      maxBytes: host.config.memory?.instructionsMaxBytes,
    }),
    loadAutoMemoryPromptStub(host.cwd, autoCfg),
  ]);
  const memory = summariseMemory(rawMemory);
  if (instructions) memory.instructions = instructions;
  if (autoStub) memory.progressive = autoStub;
  mark("context-io");
  const plan = extractPlan(host.events);
  // The system prompt advertises exactly the tool set the provider request
  // will carry this turn — the same filter chain (mode → lazy MCP → lazy plugin
  // → toolExposure + editTool) as buildProviderToolDefs — so the model never expects a tool
  // the request omits, and under lazy discovery it sees the `mcp` / `tool_catalog`
  // meta-tool rather than the individual schemas.
  const mcpCount = host.toolRegistry.all().filter((t) => t.source === "mcp").length;
  const lazyMcp = decideLazyMcp(mcpCount, host.config.mcpToolDiscovery, host.config.mcpLazyThreshold);
  const pluginCount = host.toolRegistry.all().filter((t) => t.source === "plugin").length;
  const lazyPlugin = decideLazyMcp(pluginCount, host.config.pluginToolDiscovery ?? "eager", host.config.pluginLazyThreshold);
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
  host.addAdvertisedToolNames(toolNames);
  // The shell-environment note may await a WSL probe; start it before the
  // session-notes/sections work so its latency overlaps them.
  const shellEnvironmentPromise = shellEnvironmentNote(host.config.shellPath);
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
  host.setSystemPromptCache(
    await buildSystemPrompt({
      cwd: host.cwd,
      sessionId: host.id,
      language: host.config.language,
      hostSurface: host.hostSurface,
      memory,
      plan,
      toolNames,
      skills: [...host.discoveredSkills],
      mcpInstructions: host.mcp?.listAllInstructions() ?? [],
      scratchDir: scratchDir(host.cwd, host.id),
      projectStateDir: projectStatePath(host.cwd),
      deliveryRoots: [...host.deliveryRoots],
      extra: host.systemPromptExtra ?? "",
      sessionNotes,
      shellEnvironment: await shellEnvironmentPromise,
      pathScopedRules: activePathRulesNote(host),
      pathTriggeredSkills: pathTriggeredSkillsNote(host.id),
      relevantMemories: host.pendingRelevantMemories ?? undefined,
      model: host.model,
      provider: host.config.provider ?? "anthropic",
      modelInstructions: resolveModelInstructions({
        model: host.model,
        instructionsRef: capabilitiesForModel(host.config, host.model)?.instructionsRef,
        templates: (
          host.config as {
            instructionsTemplates?: Record<string, string> | undefined;
          }
        ).instructionsTemplates,
      }),
      ...statedContextWindow(host),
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
    }),
  );
  mark("build");
  await persistVolatileInjections(host);
  mark("sp-done");
}

type FrozenVolatileHost = PersistHost & {
  systemPromptCache: (NonNullable<PersistHost["systemPromptCache"]> & { composition?: { volatile: Array<{ name: string; text: string }> } | undefined }) | null;
};

/** The wire tail is the frozen reconstruction from the durable
 * context_injection log, not the freshly assembled volatile suffix. Resume
 * and fork therefore render the exact bytes the previous process recorded,
 * and an unchanged rebuild appends nothing while still sending the same tail. */
export function syncFrozenVolatileTail(host: PersistHost): void {
  const frozenHost = host as FrozenVolatileHost;
  const cache = frozenHost.systemPromptCache;
  if (!cache) return;
  // Draft / read-only sessions without a log keep the in-memory assembled tail.
  if (!host.persisted.some((e) => e.type === "context_injection")) return;
  const volatileSuffix = renderInjectedVolatile(host.persisted);
  const stableContext = cache.stableContext ?? cache.dynamicSuffix;
  frozenHost.setSystemPromptCache({
    ...cache,
    dynamicSuffix: stableContext,
    stableContext,
    volatileSuffix,
    full: composeSystemPromptFull(cache.staticPrefix, stableContext, volatileSuffix),
  });
}

export async function persistVolatileInjections(host: PersistHost): Promise<void> {
  const writer = host as PersistHost & {
    persistEvent?: ((e: Event) => Promise<void>) | undefined;
    _materialized?: boolean | undefined;
  };
  // Draft sessions must leave no JSONL and no cwd sidecar. Injections flush
  // with the first substantive event, same as other startup records.
  if (!writer.persistEvent || host.readOnly) {
    syncFrozenVolatileTail(host);
    return;
  }
  // Drafts must leave no JSONL. A loaded or forked session already has a file.
  if (writer._materialized !== true && (host.persisted?.length ?? 0) === 0 && !host.forkedFrom) {
    syncFrozenVolatileTail(host);
    return;
  }
  const cache = host.systemPromptCache as
    | (NonNullable<PersistHost["systemPromptCache"]> & {
        composition?: { volatile: Array<{ name: string; text: string }> } | undefined;
      })
    | null;
  const sections = cache?.composition?.volatile ?? (cache?.volatileSuffix ? [{ name: "volatile", text: cache.volatileSuffix }] : []);
  if (sections.length === 0) {
    syncFrozenVolatileTail(host);
    return;
  }
  const deltas = diffVolatileInjections(latestInjectionHashes(host.persisted), sections);
  for (const delta of deltas) {
    const ev: Event = {
      type: "context_injection",
      channel: delta.channel,
      hash: delta.hash,
      text: delta.text,
    };
    host.appendEvent(ev);
    await writer.persistEvent!(ev);
    host.notify(ev);
  }
  syncFrozenVolatileTail(host);
}

interface SessionNotesCacheEntry {
  at: number;
  sandboxKey: string;
  shellPath: string | undefined;
  agentsKey: string;
  value: string;
}

// Volatile rebuilds run on the prompt path; memoize the expensive sandbox
// probe and agent summary by their mutable inputs instead of paying a sync
// probe every turn. The TTL still picks up backend provisioning changes.
const SESSION_NOTES_TTL_MS = 5 * 60_000;
const sessionNotesCache = new WeakMap<object, SessionNotesCacheEntry>();

/** Sandbox / resume / custom-agent notes for the volatile `<session_notes>` tail. */
async function buildSessionNotes(host: PersistHost): Promise<string> {
  const cachedSandboxKey = JSON.stringify({ resolution: host.sandboxResolution, sandbox: host.config.sandbox });
  const cachedShellPath = host.config.shellPath;
  const cachedAgents = host.customAgents;
  const cachedAgentsKey = [...cachedAgents.values()].map((a) => `${a.name}\u0000${(a.tools ?? []).join(",")}\u0000${a.description}`).join("\u0001");
  const now = Date.now();
  if (!host.resumedFromInterrupt) {
    const cached = sessionNotesCache.get(host);
    if (
      cached &&
      now - cached.at < SESSION_NOTES_TTL_MS &&
      cached.sandboxKey === cachedSandboxKey &&
      cached.shellPath === cachedShellPath &&
      cached.agentsKey === cachedAgentsKey
    ) {
      return cached.value;
    }
  }
  // Sandbox posture: lean mode/network + extras (while granted) → sessionNotes.
  // Permission + delivery_roots ride `<runtime>` so mid-session grants / mode
  // flips only rewrite the volatile tail, not the cached stableContext.
  const sb = host.sandboxResolution;
  const probed = detectSandboxEnforcement();
  const unavailable = sandboxUnavailableNow(host);
  const sandboxNote =
    sb.mode === "off"
      ? formatSandboxOffNote({
          backend: probed.backend,
          configuredShell: host.config.shellPath,
        })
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
          strictReadModel: sb.strictReadModel === true,
          enforcement: unavailable ? "unavailable" : probed.enforcement,
          missing: unavailable ? ["os-sandbox"] : probed.missing,
          unavailableHint: unavailable ? buildSandboxUnavailable().hint : undefined,
        });
  const customAgentsBlock = renderCustomAgentsBlock(new Map(cachedAgents));
  let resumeNote = "";
  // One-shot recovery only for a true crash/restart (stale running status).
  // A normal text-only turn end is not an interrupt — do not inject this.
  if (host.resumedFromInterrupt) {
    const cp = summarizeInterruptedToolCheckpoint(host.events, (name) => effectiveReplayPolicy(host.toolRegistry.get(name)));
    resumeNote += `\n\n${interruptedClaimResumeNote(host.interruptedRecovery?.claim, cp)}`;
  }
  // Project bootstrap stays in cached `extra`. Sandbox / resume / custom
  // agents are session-variant → `sessionNotes` (volatile).
  const notes = [customAgentsBlock, resumeNote.trim(), sandboxNote].filter((s) => s && s.trim().length > 0).join("\n\n");
  if (!host.resumedFromInterrupt) {
    sessionNotesCache.set(host, {
      at: now,
      sandboxKey: cachedSandboxKey,
      shellPath: cachedShellPath,
      agentsKey: cachedAgentsKey,
      value: notes,
    });
  }
  return notes;
}

/** Active path-scoped rules for this turn: project rules whose globs match
 * the session's touched-path set, rendered for the volatile tail. Always-on
 * rules (no paths frontmatter) ride here too — they are constant per project,
 * but the volatile placement keeps every rule in one audit-visible section
 * and costs nothing: the tail already carries the session clock. */
function activePathRulesNote(host: PersistHost): string {
  const loaded = loadPathRulesDetailed(host.cwd);
  if (loaded.errors.length > 0) {
    host.emitSystemNotice?.({
      id: "path-rule-parse",
      kind: "path_rule_parse",
      text: `project rule parse failed: ${loaded.errors.join("; ")}`,
    });
  }
  if (loaded.rules.length === 0) return "";
  const { active, pullable } = partitionPathRules(loaded.rules, host.touchedPaths);
  // One audit-visible section: resident bodies first, then the on-demand
  // index — the model sees both the active guidance and what it can pull.
  return [renderPathRules(active), renderPullableRulesIndex(pullable)].filter((part) => part.length > 0).join("\n\n");
}

type ClockHost = PersistHost & {
  persistEvent?: ((e: Event) => Promise<void>) | undefined;
  systemPromptCache: {
    staticPrefix: string;
    dynamicSuffix: string;
    full: string;
    stableContext?: string | undefined;
    volatileSuffix?: string | undefined;
  } | null;
};

/** Re-stamp the calendar date inside the cached volatile suffix. A new day is
 * the only clock change that may rewrite the tail; intra-day turns leave it
 * byte-identical. When a durable injection log exists the updated runtime
 * channel is appended there and the frozen tail is re-rendered from the log,
 * keeping the wire bytes and reload/fork rendering identical. */
export function refreshRuntimeClockImpl(host: ClockHost, now: string): void {
  const cache = host.systemPromptCache;
  if (!cache?.volatileSuffix) return;
  const today = now.slice(0, 10);
  if (today.length !== 10) return;
  if (!/(^|\n)today: /.test(cache.volatileSuffix)) return;
  const stamp = (text: string): string => text.replace(/(^|\n)today: [^\n]*/g, `$1today: ${today}`);
  const volatileSuffix = stamp(cache.volatileSuffix);
  if (volatileSuffix === cache.volatileSuffix) return;

  // Prefer logging a new runtime channel delta so the frozen tail and durable
  // log stay in lockstep after the day rolls over.
  let runtimeEvent: Extract<Event, { type: "context_injection" }> | undefined;
  for (const e of host.persisted ?? []) {
    if (e.type === "context_injection" && e.channel === "runtime") runtimeEvent = e;
  }
  if (runtimeEvent) {
    const text = stamp(runtimeEvent.text);
    if (text !== runtimeEvent.text) {
      const next: Event = {
        type: "context_injection",
        channel: "runtime",
        hash: hashVolatileText(text),
        text,
      };
      if (host.readOnly || !host.persistEvent) {
        // No durable writer: stamp the in-memory tail below.
      } else {
        host.appendEvent(next);
        void host.persistEvent(next).catch(() => undefined);
        host.notify(next);
        syncFrozenVolatileTail(host);
        return;
      }
    }
  }
  host.setSystemPromptCache({
    ...cache,
    volatileSuffix,
    full: stamp(cache.full),
  });
}

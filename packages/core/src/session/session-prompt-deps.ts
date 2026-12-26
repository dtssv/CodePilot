// Turn execution wiring: assembly of the AgentDeps the agent loop runs with.
// Every closure here reads host.* state only — the steering drain, the
// streaming-persistence event sink, permission/usage callbacks — so the
// wiring is a pure function of (host, model, span) and the mega-function
// stays a readable pipeline. Comment-heavy regions (steering durability,
// transient-vs-persisted event policy, pre-image capture ordering) moved
// verbatim; they are the contract, not decoration.

import { executeLeafTool } from "@codepilot/tools/executeLeaf.js";
import { noteCompactionForCacheAttribution, recordTurnForCacheAttribution } from "./cacheAttributionWire.js";
import { attachJobCommandForDisplay } from "@codepilot/tools/bashJobs.js";
import { resolve as pathResolve } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { prepareCall } from "./session-utils.js";
import { lookupModelReasoning, wireForEntry } from "@codepilot/providers/modelReasoning.js";
import { projectStatePath, scratchDir } from "@codepilot/paths/projectState.js";
import { pendingSystemNotices } from "./systemNotices.js";
import { adoptNativeCompactionWindow } from "./nativeCompaction.js";
import { sessionResetTokenBudget } from "./compactionBind.js";
import { collectInstructionLayers } from "@codepilot/memory/memory.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { visibleHistory } from "@codepilot/context/compaction.js";
import {
  claimSteeringItems,
  confirmSteeringConsumed as confirmSteeringConsumedItems,
  releaseSteeringClaims as releaseSteeringClaimItems,
  type SteeringItem,
} from "./session-steer.js";
import { openWorkspaceTracker, type HistoryHost } from "./session-history.js";
import { readFileOrNull } from "@codepilot/session-store/snapshots.js";
import {
  NON_MUTATING_TOOLS,
  persistAutoAcceptModeSuggestions,
  isReplayableSubagentInnerType,
  slimSubagentEvent,
} from "./session-helpers.js";
import { withProviderErrorTaxonomy } from "@codepilot/providers/errorTaxonomy.js";
import type { PromptHost } from "./session-prompt-types.js";
import type { PromptSpan } from "./session-telemetry.js";

export function assembleTurnDeps(
  host: PromptHost,
  effectiveModel: string,
  promptSpan: PromptSpan,
): AgentDeps {
  const turnConfig = { ...host.config, model: effectiveModel };
  const providerCall = host.providerOverride
    ? undefined
    : prepareCall(turnConfig, "primary", {
        resolveReasoningWire: (wireModel) => wireForEntry(lookupModelReasoning(wireModel)),
      });
  return {
      provider: withProviderErrorTaxonomy(
        host.providerOverride ??
          providerCall!.adapter,
      ),
      ...(providerCall ? { providerCall } : {}),
      tools: host.toolRegistry,
      advertisedToolNames: host.advertisedToolNames,
      activatedToolNames: host.activatedToolNames,
      artifacts: host.artifacts,
      permissions: host.permissionEngine,
      config: turnConfig,
      cwd: host.cwd,
      sessionId: host.id,
      systemPrompt: host.systemPromptCache ?? undefined,
      promptCacheKey: host.id,
      // Provider-native compaction: opt-in flows to dialects that bind it
      // (Responses); others ignore the field end to end. The adopted window
      // rides every later request as the stable prefix.
      ...(host.config.nativeCompaction
        ? {
            contextManagement: { type: "compaction" as const },
            ...(host.nativeCompactionWindow ? { nativePrefix: host.nativeCompactionWindow } : {}),
            onNativeCompaction: (item: Record<string, unknown>, coverage: number) => {
              adoptNativeCompactionWindow(host, item, coverage);
            },
          }
        : {}),
      signal: host.cancelController!.signal,
      agentMode: host.mode,
      sandbox: host.sandboxResolution,
      expandSandboxWritable: (dir, opts) =>
        host.sandbox.expandWritablePath(dir, opts).then(() => undefined),
      deliveryRoots: host.deliveryRoots,
      scratchDir: scratchDir(host.cwd, host.id),
      projectStateDir: projectStatePath(host.cwd),
      addDeliveryRoot: (dir) => host.sandbox.addDeliveryRoot(dir),
      hooks: host.hooks,
      // Not passed: no tool currently reads ctx.persistentShell (bash uses a
      // dedicated child). Keep AgentDeps.persistentShell optional for later.
      diagnosticsProvider: host.diagnosticsProviderChain(),
      postWrite: host.postWrite,
      redactText: redactSecrets,
      redactPatterns: host.redactPatterns,
      toolResultReplay: host.toolResultReplay,
      displayJobInput: attachJobCommandForDisplay,
      executeLeaf: executeLeafTool,
      persistedToolSurface: host.persistedToolSurface,
      // Installed during runtime resolution above (a plugin runtime may set
      // it); undefined → agent.ts treats the transform as a no-op.
      contextTransform: host.pluginContextTransform,
      parentSpan: promptSpan,
      dedupCache: host.dedupCache,
      fileObservations: host.fileObservations,
      compactedDroppedPaths: host.compactedDroppedPaths,
      startupInstructionSources: async () =>
        new Set((await collectInstructionLayers(host.cwd)).map((layer) => layer.source)),
      transcriptProjection:
        host.forkedFrom?.fullHistory === true &&
        !host.persisted
          .slice(host.inheritedEventCount)
          .some((e) => e.type === "compaction" && e.kind !== "micro-fold")
          ? "full-history-fork-raw"
          : "live",
      relevantMemories: host.pendingRelevantMemories ?? undefined,
      drainSteering: (opts) => {
        const scope = opts?.scope ?? "all";
        // Durable system notices live in the authoritative event log, not the
        // volatile steering queue. They repeat until a successful provider
        // request carries their ids as a delivery receipt.
        const durableSystem = pendingSystemNotices(visibleHistory(host.persisted)).map((notice) => ({
          id: notice.id,
          source: "system" as const,
          text: notice.text,
          durable: true,
          delivery: "steer" as const,
        }));
        // Any drain that consumes user steers rotates the steer controller so
        // the next provider request starts with a fresh (un-aborted) signal.
        const rotate = (): void => {
          if (host.steerController?.signal.aborted) {
            host.steerController = new AbortController();
          }
        };
        if (scope === "all") {
          const q = host.steeringQueue;
          host.steeringQueue = [];
          claimSteeringItems(host, q);
          rotate();
          host.persistInbox();
          return [...durableSystem, ...q];
        }
        // scope === "steer": take steer-delivery items + all system notices;
        // leave followup items queued for the next top-level turn.
        const take: SteeringItem[] = [];
        const keep: SteeringItem[] = [];
        for (const item of host.steeringQueue) {
          if (item.source === "system" || item.delivery === "steer") take.push(item);
          else keep.push(item);
        }
        host.steeringQueue = keep;
        claimSteeringItems(host, take);
        rotate();
        host.persistInbox();
        return [...durableSystem, ...take];
      },
      confirmSteeringConsumed: (ids) => confirmSteeringConsumedItems(host, ids),
      releaseSteeringClaims: (ids) => releaseSteeringClaimItems(host, ids),
      peekSteering: (() => {
        // Tool scheduling can ask this predicate repeatedly. Pending-notice
        // scanning is transcript-linear, so memoize on the exact append-only
        // persisted-log state observed inside this run; branch movement replaces
        // the array and new events increase length, both invalidating the cache.
        // visibleHistory (not the compacted live transcript) is the correct
        // source: a summary compaction must not erase delivery evidence.
        let scannedEvents: readonly Event[] | null = null;
        let scannedLength = -1;
        let scannedLast: Event | undefined;
        let scannedPending = false;
        const hasPendingDurableSystemNotice = () => {
          const events = host.persisted;
          const last = events[events.length - 1];
          if (events === scannedEvents && events.length === scannedLength && last === scannedLast) {
            return scannedPending;
          }
          scannedEvents = events;
          scannedLength = events.length;
          scannedLast = last;
          scannedPending = pendingSystemNotices(visibleHistory(events)).length > 0;
          return scannedPending;
        };
        return () =>
          host.steeringQueue.some(
            (i) => i.source === "system" || (i.source === "user" && i.delivery === "steer"),
          ) || hasPendingDurableSystemNotice();
      })(),
      getSteerSignal: () => host.steerController?.signal,
      onClaimProgress: async ({ phase }) => {
        let lastClaim: Extract<Event, { type: "status" }>["claim"] | undefined;
        for (const e of host.events) {
          if (e.type === "status" && e.claim) lastClaim = e.claim;
        }
        if (!lastClaim) return;
        const ev: Event = {
          type: "status",
          status: "running",
          claim: {
            ...lastClaim,
            phase,
            lastSeq: host.events.length,
          },
        };
        host.events.push(ev);
        await host.persistEvent(ev).catch(() => undefined);
        host.notify(ev);
      },
      onEvent: async (e) => {
        // `tool_started` is awaited right before execution, so the base tree
        // still reflects the pre-tool state.
        if (e.type === "tool_started" && host.turnTreePending && !NON_MUTATING_TOOLS.has(e.name)) {
          host.turnTreePending = false;
          const tracker = await openWorkspaceTracker(host as typeof host & import("./session-history.js").HistoryHost);
          host.turnBaseTree = tracker ? await tracker.capture() : null;
        }
        if (e.type === "tool_started") {
          for (const p of host.pendingWritePaths.get(e.toolCallId) ?? []) {
            const abs = pathResolve(host.cwd, p);
            if (host.turnPreImages.has(abs)) continue;
            host.turnPreImages.set(abs, await readFileOrNull(abs).catch(() => null));
          }
          host.pendingWritePaths.delete(e.toolCallId);
        }
        if (e.type === "retry" || e.type === "activity" || e.type === "policy_verdict" || e.type === "edit_delta" || e.type === "bash_output" || e.type === "plugin_ui" || e.type === "turn_budget") {
 // `turn_budget` arrives through the run's aux channel (live budget status
 // for the UI) — replaying it only resurrects a stale gauge, and at one
 // event per step it was a fifth of real session files.
 // Transient UI notice — never part of the transcript. `edit_delta`
 // is live edit progress; the tool_result holds the final outcome.
          host.notify(e);
          return;
        }
 // Stream deltas are for live UI only. Persisting every 1–2 char
 // fragment balloons ~/.codepilot/sessions/*.jsonl (90%+ of events
 // in real runs) and inflates token estimates; the final `message`
 // event already holds the complete text / tool_use blocks.
        if (e.type === "message_delta") {
          host.notify(e);
          return;
        }
        if (e.type === "subagent") {
          const inner = e.event?.type;
          // Persist usage so sub-agent token totals survive resume and can
          // be shown separately from the parent until rollup.
          const replayable = isReplayableSubagentInnerType(inner);
          if (!replayable) {
            host.notify(e);
            return;
          }
          e = slimSubagentEvent(e);
        }
        host.events.push(e);
        await host.persistEvent(e);
        host.notify(e);
        if (e.type === "compaction") {
          noteCompactionForCacheAttribution(host);
        }
        if (
          e.type === "usage" &&
          !e.rollup &&
          typeof e.usage?.input === "number" &&
          e.usage.input > 0
        ) {
          // Cache-miss attribution: feed the completed turn into the
          // per-session tracker; an attributed miss becomes a durable notice
          // so post-hoc debugging can always answer why the cache collapsed.
          {
            const outcome = recordTurnForCacheAttribution(host, {
              usage: e.usage,
              providerKey: `${host.config.provider ?? ""}/${host.config.model ?? ""}`,
              systemPromptText: host.systemPromptCache?.full,
              toolNames: host.toolRegistry?.names() ?? undefined,
            });
            if (outcome.miss) {
              const notice: Event = {
                type: "system_notice",
                id: `cachemiss-${Date.now()}`,
                kind: "cache_miss_attributed",
                text: `prompt cache miss attributed: ${outcome.cause} — ${outcome.detail}`,
                ts: Date.now(),
              } as Event;
              host.events.push(notice);
              await host.persistEvent(notice);
              host.notify(notice);
            }
          }
          // Window utilization measures the WHOLE prompt, not the full-price
          // lane: `input` excludes cache traffic by the UsageInfo invariant,
          // so in a warm-cache session it collapses to the new-token delta
          // while the cached bulk still occupies the window (the gauge then
          // reads ~1% of a nearly full window). `promptTokens` is the
          // contract-reserved measurement; the lane sum is the equivalent
          // fallback since normalized lanes never overlap.
          const promptTotal = e.usage.promptTokens
            ?? e.usage.input + (e.usage.cacheRead ?? 0) + (e.usage.cacheWrite ?? 0);
          host.lastProviderInputTokens = promptTotal;
          // Anchor the hybrid context estimate to this measurement: the
          // provider tokenised everything in the log up to now, so the event
          // count here is the boundary past which later events are estimated.
          host.contextAnchor = { input: promptTotal, eventCount: host.events.length };
        }
 // plan_done approval: leave plan mode. Land in `agent` so the
 // approved plan can be executed — UNLESS the user entered plan mode
 // from `chat` (they wanted answers + a plan, not autonomous edits),
 // in which case restore `chat` and let them opt into agent mode.
        if (e.type === "mode_request") {
          // A suggest_mode acceptance may carry "remember" → auto-accept
          // future suggestions this session (the "Always switch" choice), and
          // persist the preference to the matching config so it survives a restart.
          if (e.rememberAuto) {
            host.autoAcceptModeSuggestions = true;
            host.permissionEngine.setAutoAcceptModeSuggestions(true);
            const scope = e.rememberAutoScope ?? "user";
            if (scope === "repo" || scope === "user") {
              void persistAutoAcceptModeSuggestions(scope, host.cwd).catch(() => undefined);
            }
          }
          const target = e.mode === "agent" && host.prePlanMode === "chat"
            ? "chat"
            : e.mode;
          await host.modes.setAgentMode(target);
        }
 // Track files touched by write/edit/apply_patch/notebook_edit for snapshot
 // rewind.
        if (e.type === "tool_call") {
          const t = e as { type: "tool_call"; id: string; name: string; input: unknown };
          if (
            t.name === "write_file" ||
            t.name === "edit_file" ||
            t.name === "apply_patch" ||
            t.name === "notebook_edit"
          ) {
            const inp = t.input as Record<string, unknown> | undefined;
            const paths: string[] = [];
            // notebook_edit names its target `notebook_path`; the others `path`.
            const path = t.name === "notebook_edit" ? inp?.notebook_path : inp?.path;
            if (typeof path === "string") paths.push(path);
 // apply_patch may touch multiple files — parse is expensive, so
 // we rely on the patch's own `*** Add/Delete/Update File:` / `*** Move to:` lines.
            if (t.name === "apply_patch" && typeof inp?.patch === "string") {
              for (const m of (inp.patch as string).matchAll(/\*\*\* (?:(?:Add|Delete|Update) File|Move to): (.+)/g)) {
                paths.push(m[1]!.trim());
              }
            }
            for (const p of paths) host.touchedFiles.add(p);
            if (paths.length > 0) {
              host.pendingWritePaths.set(t.id, paths);
              // Capture pre-images here (not only on tool_started). The
              // scheduler may early-start exclusives as soon as admit runs;
              // registering paths without bytes still races if a later
              // refactor admits before this handler finishes.
              for (const p of paths) {
                const abs = pathResolve(host.cwd, p);
                if (host.turnPreImages.has(abs)) continue;
                host.turnPreImages.set(
                  abs,
                  await readFileOrNull(abs).catch(() => null),
                );
              }
            }
          }
        }
      },
      // Wrapped so an Always grant unlocks other in-flight permission
      // prompts the new rule now covers (pending-batch unlock).
      onPermissionRequest: host.onPermissionRequest
        ? (req) => host.onPermissionRequestWithBatch(req)
        : undefined,
      onModeSuggestionAlways: (scope) => {
        host.autoAcceptModeSuggestions = true;
        host.permissionEngine.setAutoAcceptModeSuggestions(true);
        if (scope === "repo" || scope === "user") {
          void persistAutoAcceptModeSuggestions(scope, host.cwd).catch(() => undefined);
        }
      },
      // Background classifier for `auto` permission mode. Built lazily and
      // reused; only consulted by agent-tools when the mode is `auto`.
      permissionClassifier: host.getPermissionClassifier(),
      escalationClassifier: host.getEscalationClassifier(),
      onAskUser: host.onAskUser,
      onUsage: (u) => {
        // Record the turn for cache-waste attribution. A re-bill right after
        // a compaction/branch is expected (new content), so carry that flag.
        if ((u.input ?? 0) > 0) {
          host.cacheTurns.push({
            at: Date.now(),
            model: host.model,
            input: u.input ?? 0,
            cacheRead: u.cacheRead ?? 0,
            cacheWrite: u.cacheWrite ?? 0,
            contextChanged: host.contextChangedForNextTurn,
          });
          host.contextChangedForNextTurn = false;
        }
      },
      onRateLimit: (info) => {
        host.rateLimitSnapshot = info;
      },
      // Mid-run compaction: agent already detected pressure (local estimate
      // OR last provider inputTokens). Force — do not re-gate on the local
      // estimator, which under-counts vs gateway usage and can let requests
      // climb past the configured contextWindow.
      compactNow: async (opts) => {
        const before = host.events;
        await host.maybeCompact({ force: true, trigger: opts?.trigger ?? "mid-turn" });
        if (host.events === before) return null;
        return host.events.slice();
      },
      resetTokenBudget: async (opts) => sessionResetTokenBudget(host, {
        trigger: opts?.trigger ?? "overflow",
        reason: "overflow shrink ladder exhausted",
      }),
      pruneNow: async () => {
        const pruned = await host.maybePruneToolResults();
        if (!pruned) return null;
        return host.events.slice();
      },
      onWarmableRequest: (candidate) => host.scheduleCacheWarm(candidate),
      lastProviderInputTokens: host.lastProviderInputTokens,
      foldedToolResultStubs: host.foldedToolResultStubs,
    };
}

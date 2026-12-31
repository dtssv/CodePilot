// Session-state rehydration: consumes the store disk image and rebuilds the live
// session view (compaction overlays, tool surfaces, undo stacks, model selection, titles).

import { writeFile } from "node:fs/promises";
import { seedActivatedToolNames, seedAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { applyToolResultPruneOverlays, liveTranscript, visibleHistory } from "@codepilot/context/compaction.js";
import { seedTreeCostLedger } from "@codepilot/context/usageAccounting.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { type ToolRegistry } from "@codepilot/kernel/types.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import { extractTouchedPaths } from "@codepilot/memory/pathRules.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { applyProviderAndModel } from "@codepilot/providers/providerCatalog.js";
import { type ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { invalidateSessionIndex } from "@codepilot/session-store/derivedIndex.js";
import { linkIdForEvent } from "@codepilot/session-store/eventMeta.js";
import { SESSION_FORMAT_VERSION } from "@codepilot/session-store/migrate.js";
import { sessionTurnFloor } from "@codepilot/session-store/projection.js";
import { readSessionDiskImage } from "@codepilot/session-store/read.js";
import { buildBranchPathFromTree, normalizeCompactionKeepFrom } from "@codepilot/session-store/treePath.js";
import { type CustomAgent } from "@codepilot/skills/customAgents.js";
import type { Skill } from "@codepilot/skills/skills.js";
import { type OutputStyle } from "@codepilot/system-prompt";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { nativeCompactionActive, nativeCompactionIdentity, restoreNativeCompactionWindow } from "./nativeCompaction.js";
import { relativizeTouchedPath } from "./sessionPaths.js";
import { deriveTitleFromText, firstTitleWorthyUserText, isWeakTitleSource, loadTitleFromDisk, titleSidecarPath } from "./sessionUtils.js";

export {
  parseSessionForkOrigin,
  parseSessionFormatHeader,
} from "@codepilot/session-store/format.js";

import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";

type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string | undefined;
  volatileSuffix?: string | undefined;
} | null;
export interface PersistHostPart1 {
  touchedPaths: ReadonlySet<string>;
  treeCostLedger?: Parameters<typeof seedTreeCostLedger>[2] | undefined;
  id: string;
  cwd: string;
  coreVersion: string;
  readOnly: boolean;
  config: CodepilotConfig;
  model: string;
  activeProviderId: string | undefined;
  mode: AgentMode;
  events: readonly Event[];
  persisted: readonly Event[];
  /** Every event in the file, including other branches. `persisted` is the
   * path to the current leaf. */
  allPersisted?: readonly Event[] | undefined;
  /** Current branch leaf node id; new events become its children. */
  treeLeafNodeId?: string | undefined;
  /** Monotonic node-id suffix for newly persisted events. */
  nodeSeq?: number | undefined;
  lastPersistedLinkId: string | undefined;
  /** Fork provenance written into the format header; history is read from the
   * parent at load time rather than copied into this file. */
  forkedFrom?: ForkOrigin | undefined;
  inheritedEventCount?: number | undefined;
}

export interface PersistHostPart2 {
  gitBranchCache: string | undefined;
  /** Optional injected provider adapter (SDK/replay); its identity scopes a
   * persisted native compaction window. */
  providerOverride?: import("@codepilot/contracts/chatProvider.js").ChatProvider | undefined;
  /** Serializes JSONL appends for this session (see sessionPersistEvent). */
  _persistQueue?: Promise<void> | undefined;
  /** Serializes write-queue INSERTION in stamp order. Image offload stays
   * concurrent with the predecessor's disk write, but a slow offload can no
   * longer let a later event jump the chain ahead of an earlier one. */
  _insertionGate?: Promise<void> | undefined;
  /** Lines held off disk while the session is still an unprompted draft.
   * Startup noise (model/system_notice) must not materialize a file for a
   * session the user never typed into; the lines flush — in order — when the
   * first non-noise event materializes the session. */
  _deferredLines?: string[] | undefined;
  /** True once any event has been queued for disk in this process. Drives the
   * one-time format-header check; with deferred lines the first disk write is
   * not guaranteed to be `persisted.length === 1`. */
  _flushClaimed?: boolean | undefined;
  /** True once a non-noise event has materialized this session on disk. */
  _materialized?: boolean | undefined;
  /** Set when a failed append could not be truncated back; further writes refuse. */
  _persistHalted?: boolean | undefined;
  _persistHaltReported?: boolean | undefined;
  turnCounter: number;
  title: string | null;
  tornTailRepairs: number;
  toolRegistry: ToolRegistry;
  /** Session-monotonic wire tool names (prompt-cache stability). */
  advertisedToolNames: ReadonlySet<string>;
  activatedToolNames: ReadonlySet<string>;
  persistedToolSurface: ReadonlySet<string>;
  artifacts: ArtifactStore;
  sandboxResolution: ResolvedSandbox;
  permissionEngine: PermissionEngine;
}

export interface PersistHostPart3 {
  /** Constructed during assembly before any prompt build; the system-prompt
   * adjudication seam reads it so hook rewrites reach the first prompt too. */
  hooks: import("@codepilot/hooks/hooks.js").HookEngine;
  deliveryRoots: readonly string[];
  systemPromptExtra: string | undefined;
  discoveredSkills: readonly Skill[];
  customAgents: ReadonlyMap<string, CustomAgent>;
  hostSurface: "cli" | "tui" | "vscode" | "idea";
  outputStyle: OutputStyle;
  resumedFromInterrupt: boolean;
  /** Present after crash seal; used to enrich the volatile resume note. */
  interruptedRecovery?: InterruptedRunInfo | undefined;
  /** Live MCP manager (null when none / still starting). */
  mcp: McpManager | null;
  systemPromptCache: SystemPromptCache;
  /** Query-time recall block for the current turn; rides the volatile tail. */
  pendingRelevantMemories?: string | null | undefined;
  /** Last provider-reported input tokens (context gauge / compaction anchor). */
  usageState: import("./usageState.js").UsageState;
  compactionState: import("./compactionState.js").CompactionState;
  eventSink: BoundedSinkQueue | undefined;
  notify(e: Event): void;
  rebuildUndoStacks(): void;
  emitSystemNotice?(input: { id: string; kind: string; text: string }): void;
}

export interface PersistHostPart4 {
  appendEvent(event: Event): void;
  setEvents(value: Event[]): void;
  setPersisted(value: Event[]): void;
  appendPersisted(event: Event): void;
  removePersistedEvent(event: Event): void;
  setAllPersisted(value: Event[]): void;
  appendAllPersisted(event: Event): void;
  setTreeLeafNodeId(value: string | undefined): void;
  setNodeSeq(value: number): void;
  setLastPersistedLinkId(value: string | undefined): void;
  setForkedFrom(value: ForkOrigin | undefined): void;
  setInheritedEventCount(value: number): void;
  setTitle(value: string | null): void;
  setTurnCounter(value: number): void;
  clearTouchedPaths(): void;
  addTouchedPath(path: string): void;
  replaceAdvertisedToolNames(names: Iterable<string>): void;
  replaceActivatedToolNames(names: Iterable<string>): void;
  clearPersistedToolSurface(): void;
  addPersistedToolSurface(names: Iterable<string>): void;
  setTornTailRepairs(value: number): void;
  setGitBranchCache(value: string | undefined): void;
  addAdvertisedToolNames(names: Iterable<string>): void;
}

export interface PersistHostPart5 {
  setConfig(value: CodepilotConfig): void;
  setModel(value: string): void;
  setActiveProviderId(value: string | undefined): void;
  setCustomAgents(value: ReadonlyMap<string, CustomAgent>): void;
  setDiscoveredSkills(value: readonly Skill[]): void;
  setSystemPromptCache(value: SystemPromptCache): void;
  setResumedFromInterrupt(value: boolean): void;
  setInterruptedRecovery(value: InterruptedRunInfo | undefined): void;
  setMcp(value: McpManager | null): void;
  setRecallSessionChars(value: number): void;
  setMemoryIndexDirty(value: boolean): void;
  setPendingRelevantMemories(value: string | null): void;
}

export type PersistHost = PersistHostPart1 & PersistHostPart2 & PersistHostPart3 & PersistHostPart4 & PersistHostPart5;

/**
 * Fold persisted `pin` control events onto their target messages. Latest
 * pin per message id wins (so a later unpin overrides an earlier pin). Runs
 * on load and is cheap (one pass; sessions rarely have many pins).
 */
function applyPersistedPins(events: readonly Event[]): void {
  const latest = new Map<string, boolean>();
  for (const e of events) {
    if (e.type === "pin") latest.set(e.messageId, e.pinned);
  }
  if (latest.size === 0) return;
  for (const e of events) {
    if (e.type === "message" && latest.has(e.id)) {
      e.pinned = latest.get(e.id) ? true : undefined;
    }
  }
}

export { SESSION_FORMAT_VERSION };

export async function sessionLoadFromDisk(host: PersistHost): Promise<void> {
  host.compactionState.setNativeWindow(null);
  const image = await readSessionDiskImage(host, liveTranscript);
  if (image !== null) {
    // An existing file (including a fork header with an inherited prefix) is
    // already durable. Later injections must append rather than sit in the
    // draft deferral queue.
    host._materialized = true;
    const migrated = image.events;
    const inheritedCount = image.inheritedCount;
    host.setInheritedEventCount(inheritedCount);
    if (image.forkedFrom) host.setForkedFrom(image.forkedFrom);
    host.setAllPersisted(migrated);
    host.setTreeLeafNodeId(image.leafNodeId);
    host.setNodeSeq(migrated.length);
    host.setPersisted(normalizeCompactionKeepFrom(migrated, buildBranchPathFromTree(migrated, image.branchTree, image.leafNodeId)));
    // The mirrored log carries every completion rollup; seeding here rebuilds
    // tree-budget enforcement across a restart (the in-memory ledger alone
    // would restart at zero and the configured budget would silently reset).
    {
      const seedHost = host;
      seedTreeCostLedger(host.persisted, seedHost.model, seedHost.treeCostLedger);
    }
    const advertised = new Set<string>();
    seedAdvertisedToolNames(advertised, host.persisted);
    host.replaceAdvertisedToolNames(advertised);
    const activated = new Set<string>();
    seedActivatedToolNames(activated, host.persisted);
    // Older logs predate on-demand activation: any persisted artifact pointer
    // needs read_artifact on the wire for the resumed model to retrieve it.
    if (host.persisted.some((e) => e.type === "tool_result" && typeof e.artifactRef === "string" && e.artifactRef.length > 0)) {
      activated.add("read_artifact");
    }
    host.replaceActivatedToolNames(activated);
    // The touched-path set is derived state too: a reloaded session must keep
    // the path-scoped rules its earlier turns activated, or a rule would
    // silently drop out of the volatile tail across a restart.
    host.clearTouchedPaths();
    for (const e of host.persisted) {
      if (e.type !== "message" || e.role !== "assistant") continue;
      for (const block of e.content) {
        if (block.type === "tool_use") {
          for (const raw of extractTouchedPaths(block.input)) {
            host.addTouchedPath(relativizeTouchedPath(host.cwd, raw));
          }
        }
      }
    }
    host.clearPersistedToolSurface();
    for (let i = host.persisted.length - 1; i >= 0; i--) {
      const e = host.persisted[i]!;
      if (e.type === "tool_surface" && Array.isArray(e.names)) {
        host.addPersistedToolSurface(e.names);
        break;
      }
    }
    // A full-history fork inherits the parent's raw log, including turns the
    // parent had already compacted away. Keep them materialized until this
    // child compacts on its own; afterwards the normal live view applies.
    const ownCompaction =
      host.forkedFrom?.fullHistory === true && host.persisted.slice(inheritedCount).some((e) => e.type === "compaction" && e.kind !== "micro-fold");
    host.setEvents(
      host.forkedFrom?.fullHistory === true && !ownCompaction ? applyToolResultPruneOverlays(visibleHistory(host.persisted)) : liveTranscript(host.persisted),
    );
    // Reapply compaction anchors: the latest `pin` per message id wins
    // (append-only safe — the original message line is never rewritten).
    applyPersistedPins(host.events);
    // Rebuild undo/redo stacks so `/undo` survives a reload.
    host.rebuildUndoStacks();
    for (let i = host.persisted.length - 1; i >= 0; i--) {
      const link = linkIdForEvent(host.persisted[i]!);
      if (link) {
        host.setLastPersistedLinkId(link);
        break;
      }
    }
    // Seed the turn counter from the highest claim turn already recorded (or
    // the user-message count as a fallback), so a resumed run's claim does not
    // restart numbering at 1.
    host.setTurnCounter(sessionTurnFloor(host.persisted));
    // Restore the last chosen model/provider from JSONL `type:"model"` events;
    // without it resume keeps the process default and a wrong model busts the
    // prompt-cache prefix.
    rehydrateModelFromPersisted(host);
  }
  restoreNativeWindowOnLoad(host);
  // Hydrate title from sidecar; if missing or a weak nudge ("继续"), recover
  // from the first real user prompt so resume does not retitle the session.
  const t = await loadTitleFromDisk(host.id);
  if (t && !isWeakTitleSource(t)) {
    host.setTitle(t);
  } else {
    const first = firstTitleWorthyUserText(host.persisted);
    if (first) {
      const derived = deriveTitleFromText(first);
      if (derived && derived !== "(untitled)") {
        host.setTitle(derived);
        await writeFile(titleSidecarPath(host.id), derived, "utf-8")
          .then(() => invalidateSessionIndex())
          .catch(() => undefined);
      }
    }
  }
}

/** Re-read this session's JSONL into memory from scratch. A fresh fork uses
 * this after writing its format header so the inherited parent prefix is
 * visible immediately, without waiting for a process restart. */
export async function sessionReloadFromDisk(host: PersistHost): Promise<void> {
  host.setPersisted([]);
  host.setAllPersisted([]);
  host.setEvents([]);
  host.setLastPersistedLinkId(undefined);
  host.setTreeLeafNodeId(undefined);
  host.setNodeSeq(0);
  await sessionLoadFromDisk(host);
}

/** Restore a durable provider-native compaction window when the current
 * model/endpoint still matches its producer identity. */
function restoreNativeWindowOnLoad(host: PersistHost): void {
  if (!nativeCompactionActive({ config: host.config, providerOverride: host.providerOverride, compactionState: host.compactionState, model: host.model })) {
    host.compactionState.setNativeWindow(null);
    return;
  }
  const identity = nativeCompactionIdentity({ config: host.config, model: host.model, providerOverride: host.providerOverride });
  host.compactionState.setNativeWindow(restoreNativeCompactionWindow(host.persisted, identity) ?? null);
}

/** Apply the latest `{ type: "model" }` event onto the in-memory session. */
function rehydrateModelFromPersisted(host: PersistHost): void {
  let last: Extract<Event, { type: "model" }> | undefined;
  for (const e of host.persisted) {
    if (e.type === "model") last = e;
  }
  if (!last?.model) return;
  const prevModel = host.model;
  const prevProvider = host.activeProviderId;
  // The persisted preset may have been deleted from the config since this
  // session last ran (or the whole providers map may be gone). useProvider
  // throws on an unknown preset — that must never make the session itself
  // unloadable: fall back to the bare model (it may still resolve through the
  // flat config or another preset), and failing that keep whatever the factory
  // already resolved. The user re-picks a model; the transcript is never held
  // hostage to a stale providerId.
  let applied: ReturnType<typeof applyProviderAndModel> | undefined;
  try {
    applied = applyProviderAndModel(host.config, last.providerId, last.model);
  } catch {
    try {
      applied = applyProviderAndModel(host.config, undefined, last.model);
    } catch {
      applied = undefined;
    }
  }
  if (!applied) return;
  host.setConfig(applied.config);
  host.setModel(applied.model);
  host.setActiveProviderId(applied.providerId);
  host.compactionState.setNativeWindow(null);
  // Same as setEndpoint: a restored model re-bills the prompt under its own
  // tokeniser / window, so prior measurements must not anchor the gauge.
  if (applied.model !== prevModel || applied.providerId !== prevProvider) {
    host.usageState.resetMeasurement();
  }
}

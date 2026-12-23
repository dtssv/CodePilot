// Session-state rehydration: consumes the store disk image and rebuilds the live
// session view (compaction overlays, tool surfaces, undo stacks, model selection, titles).

import { writeFile } from "node:fs/promises";
import { seedActivatedToolNames, seedAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { seedTreeCostLedger } from "@codepilot/context/usageAccounting.js";
import { extractTouchedPaths } from "@codepilot/memory/pathRules.js";
import { relativizeTouchedPath } from "./session-paths.js";
import { applyToolResultPruneOverlays, liveTranscript, visibleHistory } from "@codepilot/context/compaction.js";
import { applyProviderAndModel } from "@codepilot/providers/providerCatalog.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";

import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { type ResolvedSandbox } from "@codepilot/sandbox/sandbox.js";
import { type CustomAgent } from "@codepilot/skills/customAgents.js";
import type { Skill } from "@codepilot/skills/skills.js";
import { type OutputStyle } from "@codepilot/system-prompt/index.js";
import { linkIdForEvent } from "@codepilot/session-store/eventMeta.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { type ToolRegistry } from "@codepilot/toolkernel/types.js";

import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event, InterruptedRunInfo } from "@codepilot/contracts/events.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";

import { SESSION_FORMAT_VERSION } from "@codepilot/session-store/migrate.js";
import { readSessionDiskImage } from "@codepilot/session-store/read.js";
import { buildBranchPath } from "@codepilot/session-store/treePath.js";

import { foldSessionProjection } from "@codepilot/session-store/projection.js";
import { deriveTitleFromText, firstTitleWorthyUserText, isWeakTitleSource, loadTitleFromDisk, titleSidecarPath } from "./session-utils.js";

export { parseSessionForkOrigin, parseSessionFormatHeader } from "@codepilot/session-store/format.js";

import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";

type SystemPromptCache = {
  staticPrefix: string;
  dynamicSuffix: string;
  full: string;
  stableContext?: string;
  volatileSuffix?: string;
} | null;

/** Threshold above which an inline image is offloaded to an artifact. */

export type PersistHost = {
  touchedPaths: Set<string>;
  treeCostLedger?: Parameters<typeof seedTreeCostLedger>[2];
  id: string;
  cwd: string;
  coreVersion: string;
  readOnly: boolean;
  config: CodepilotConfig;
  model: string;
  activeProviderId: string | undefined;
  mode: AgentMode;
  events: Event[];
  persisted: Event[];
 /** Every event in the file, including other branches. `persisted` is the
  * path to the current leaf. */
  allPersisted?: Event[];
  /** Current branch leaf node id; new events become its children. */
  treeLeafNodeId?: string;
  /** Monotonic node-id suffix for newly persisted events. */
  nodeSeq?: number;
  lastPersistedLinkId: string | undefined;
  /** Fork provenance written into the format header; history is read from the
   * parent at load time rather than copied into this file. */
  forkedFrom?: ForkOrigin;
  inheritedEventCount?: number;
  gitBranchCache: string | undefined;
  /** Serializes JSONL appends for this session (see sessionPersistEvent). */
  _persistQueue?: Promise<void>;
  /** Serializes write-queue INSERTION in stamp order. Image offload stays
   * concurrent with the predecessor's disk write, but a slow offload can no
   * longer let a later event jump the chain ahead of an earlier one. */
  _insertionGate?: Promise<void>;
  /** Lines held off disk while the session is still an unprompted draft.
   * Startup noise (model/system_notice) must not materialize a file for a
   * session the user never typed into; the lines flush — in order — when the
   * first non-noise event materializes the session. */
  _deferredLines?: string[];
  /** True once any event has been queued for disk in this process. Drives the
   * one-time format-header check; with deferred lines the first disk write is
   * no longer reliably `persisted.length === 1`. */
  _flushClaimed?: boolean;
  /** True once a non-noise event has materialized this session on disk. */
  _materialized?: boolean;
  turnCounter: number;
  title: string | null;
  tornTailRepairs: number;
  toolRegistry: ToolRegistry;
  /** Session-monotonic wire tool names (prompt-cache stability). */
  advertisedToolNames: Set<string>;
  activatedToolNames: Set<string>;
  persistedToolSurface: Set<string>;
  artifacts: ArtifactStore;
  sandboxResolution: ResolvedSandbox;
  permissionEngine: PermissionEngine;
  /** Constructed during assembly before any prompt build; the system-prompt
   * adjudication seam reads it so hook rewrites reach the first prompt too. */
  hooks: import("@codepilot/hooks/hooks.js").HookEngine;
  deliveryRoots: string[];
  systemPromptExtra: string | undefined;
  discoveredSkills: Skill[];
  customAgents: Map<string, CustomAgent>;
  hostSurface: "cli" | "tui" | "vscode" | "idea";
  outputStyle: OutputStyle;
  resumedFromInterrupt: boolean;
  /** Present after crash seal; used to enrich the volatile resume note. */
  interruptedRecovery?: InterruptedRunInfo;
  /** Live MCP manager (null when none / still starting). */
  mcp: McpManager | null;
  systemPromptCache: SystemPromptCache;
  /** Last provider-reported input tokens (context gauge / compaction anchor). */
  lastProviderInputTokens: number;
  contextAnchor: { input: number; eventCount: number } | null;
  foldedToolResultStubs: Map<string, string>;
  eventSink: BoundedSinkQueue | undefined;
  notify(e: Event): void;
  rebuildUndoStacks(): void;
};

/**
 * Fold persisted `pin` control events onto their target messages. Latest
 * pin per message id wins (so a later unpin overrides an earlier pin). Runs
 * on load and is cheap (one pass; sessions rarely have many pins).
 */
function applyPersistedPins(events: Event[]): void {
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
  const image = await readSessionDiskImage(host, liveTranscript);
  if (image !== null) {
    const migrated = image.events;
    const inheritedCount = image.inheritedCount;
    host.inheritedEventCount = inheritedCount;
    if (image.forkedFrom) host.forkedFrom = image.forkedFrom;
    host.allPersisted = migrated;
    host.treeLeafNodeId = image.leafNodeId;
    host.nodeSeq = migrated.length;
    host.persisted = buildBranchPath(migrated, image.leafNodeId);
 // The mirrored log carries every completion rollup; seeding here rebuilds
 // tree-budget enforcement across a restart (the in-memory ledger alone
 // would restart at zero and the configured budget would silently reset).
    {
      const seedHost = host;
      seedTreeCostLedger(host.persisted, seedHost.model, seedHost.treeCostLedger);
    }
    host.advertisedToolNames.clear();
    seedAdvertisedToolNames(host.advertisedToolNames, host.persisted);
    host.activatedToolNames.clear();
    seedActivatedToolNames(host.activatedToolNames, host.persisted);
 // The touched-path set is derived state too: a reloaded session must keep
 // the path-scoped rules its earlier turns activated, or a rule would
 // silently drop out of the volatile tail across a restart.
    host.touchedPaths.clear();
    for (const e of host.persisted) {
      if (e.type !== "message" || e.role !== "assistant") continue;
      for (const block of e.content) {
        if (block.type === "tool_use") {
          for (const raw of extractTouchedPaths(block.input)) {
            host.touchedPaths.add(relativizeTouchedPath(host.cwd, raw));
          }
        }
      }
    }
    host.persistedToolSurface.clear();
    for (let i = host.persisted.length - 1; i >= 0; i--) {
      const e = host.persisted[i]!;
      if (e.type === "tool_surface" && Array.isArray(e.names)) {
        for (const n of e.names) host.persistedToolSurface.add(n);
        break;
      }
    }
    // A full-history fork inherits the parent's raw log, including turns the
    // parent had already compacted away. Keep them materialized until this
    // child compacts on its own; afterwards the normal live view applies.
    const ownCompaction =
      host.forkedFrom?.fullHistory === true &&
      host.persisted
        .slice(inheritedCount)
        .some((e) => e.type === "compaction" && e.kind !== "micro-fold");
    host.events =
      host.forkedFrom?.fullHistory === true && !ownCompaction
        ? applyToolResultPruneOverlays(visibleHistory(host.persisted))
        : liveTranscript(host.persisted);
    // Reapply compaction anchors: the latest `pin` per message id wins
    // (append-only safe — the original message line is never rewritten).
    applyPersistedPins(host.events);
    // Rebuild undo/redo stacks so `/undo` survives a reload.
    host.rebuildUndoStacks();
    for (let i = host.persisted.length - 1; i >= 0; i--) {
      const link = linkIdForEvent(host.persisted[i]!);
      if (link) {
        host.lastPersistedLinkId = link;
        break;
      }
    }
    // Seed the turn counter from the highest claim turn already recorded (or
    // the user-message count as a fallback), so a resumed run's claim does not
    // restart numbering at 1.
    const projected = foldSessionProjection(host.persisted);
    host.turnCounter = Math.max(projected.run.maxClaimTurn, projected.turns.userTurns);
    // Restore the last chosen model/provider from JSONL `type:"model"` events;
    // without it resume keeps the process default and a wrong model busts the
    // prompt-cache prefix.
    rehydrateModelFromPersisted(host);
  }
 // Hydrate title from sidecar; if missing or a weak nudge ("继续"), recover
 // from the first real user prompt so resume does not retitle the session.
  const t = await loadTitleFromDisk(host.id);
  if (t && !isWeakTitleSource(t)) {
    host.title = t;
  } else {
    const first = firstTitleWorthyUserText(host.persisted);
    if (first) {
      const derived = deriveTitleFromText(first);
      if (derived && derived !== "(untitled)") {
        host.title = derived;
        await writeFile(titleSidecarPath(host.id), derived, "utf-8").catch(() => undefined);
      }
    }
  }
}

/** Re-read this session's JSONL into memory from scratch. A fresh fork uses
 * this after writing its format header so the inherited parent prefix is
 * visible immediately, without waiting for a process restart. */
export async function sessionReloadFromDisk(host: PersistHost): Promise<void> {
  host.persisted = [];
  host.allPersisted = [];
  host.events = [];
  host.lastPersistedLinkId = undefined;
  host.treeLeafNodeId = undefined;
  host.nodeSeq = 0;
  await sessionLoadFromDisk(host);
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
  host.config = applied.config;
  host.model = applied.model;
  host.activeProviderId = applied.providerId;
  // Same as setEndpoint: a restored model re-bills the prompt under its own
  // tokeniser / window, so prior measurements must not anchor the gauge.
  if (applied.model !== prevModel || applied.providerId !== prevProvider) {
    host.lastProviderInputTokens = 0;
    host.contextAnchor = null;
    host.foldedToolResultStubs.clear();
  }
}


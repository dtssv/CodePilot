import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve as pathResolve } from "node:path";
import { liveTranscript, rewoundIndices, visibleHistory } from "@codepilot/context/compaction.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import { WorkspaceTracker, type TreeChange } from "@codepilot/workspace/workspaceTracker.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { createSnapshot, listSnapshots, rewindToSnapshot } from "@codepilot/session-store/snapshots.js";
import { TASK_BOUNDARY_MARKER } from "./sessionHelpers.js";
import { linkIdForEvent } from "@codepilot/session-store/eventMeta.js";
import { buildBranchTree } from "@codepilot/session-store/treePath.js";

export type UndoEntry = {
  baselineId: string;
  afterId: string;
  label: string;
  baseTree?: string | undefined;
  afterTree?: string | undefined;
};

export type HistoryHost = {
  cwd: string;
  id: string;
  config: CodepilotConfig;
  readOnly: boolean;
  undoState: import("./undoState.js").UndoState;
  events: readonly Event[];
  appendEvent(e: Event): void;
  setEvents(value: Event[]): void;
  persisted: readonly Event[];
  allPersisted: readonly Event[];
  treeLeafNodeId: string | undefined;
  lastPersistedLinkId: string | undefined;
  setLastPersistedLinkId(value: string | undefined): void;
  usageState: import("./usageState.js").UsageState;
  compactionState: import("./compactionState.js").CompactionState;
  persistEvent(e: Event): Promise<void>;
  lifecycle: Pick<import("./sessionDomains.js").SessionLifecycleDomain, "reloadFromDisk">;
  turns: Pick<import("./sessionDomains.js").SessionTurnsDomain, "isBusy">;
  notify(e: Event): void;
};

/**
 * Snapshot the current on-disk state of every file the agent has touched
 * this session. Returns a snapshot id that can be passed to `rewind`.
 * Call this at a "known-good" boundary (e.g. after tests pass) so the
 * user can later undo a broken sequence of edits.
 */
export async function sessionSnapshot(host: HistoryHost, label: string): Promise<string> {
  const paths = host.undoState.touchedFiles();
  if (paths.length === 0) {
    // Nothing touched yet — still record a snapshot so rewind can detect
    // files created after this point.
  }
  return createSnapshot(host.cwd, paths, label, { sessionId: host.id });
}

/** Rewind every touched file to its state at snapshot `id`. */
export async function sessionRewind(host: HistoryHost, id: string): Promise<{ restored: string[]; deleted: string[] }> {
  return rewindToSnapshot(host.cwd, id);
}

/** List available snapshots (oldest first). */
export async function sessionListSnapshots(host: HistoryHost): Promise<{ id: string; label: string; createdAt: string; fileCount: number }[]> {
  return listSnapshots(host.cwd);
}

/** Append (and persist) an `undo_boundary` control event so the undo/redo
 * stacks can be rebuilt after a reload. Not notified to subscribers and not a
 * model-visible event. */
export async function persistUndoBoundary(host: HistoryHost, action: "push" | "undo" | "redo", entry: UndoEntry): Promise<void> {
  const ev: Event = { type: "undo_boundary", action, ...entry };
  host.appendEvent(ev);
  await host.persistEvent(ev).catch(() => undefined);
}

/** Undo the last agent turn's file edits. */
export async function sessionUndo(host: HistoryHost): Promise<{
  restored: string[];
  deleted: string[];
  label: string;
  diverged: string[];
}> {
  const entry = host.undoState.popUndo();
  if (!entry) throw new Error("Nothing to undo.");
  const { shellReverted, ...result } = await revertUndoEntry(host, entry);
  // The filesystem is reverted but the transcript still claims those writes
  // happened. Append a model-visible notice so the next turn sees the real
  // state. Append-only (no truncation) keeps the event-sourced log intact.
  const changed = [...new Set([...result.restored, ...result.deleted])].sort();
  const fileList = changed.length > 0 ? changed.join(", ") : "(no tracked files)";
  const divergedNote =
    result.diverged.length > 0 ? ` Files SKIPPED because they changed after the turn (your edits preserved, NOT reverted): ${result.diverged.join(", ")}.` : "";
  const notice: Event = {
    type: "message",
    id: `msg_${randomUUID()}`,
    role: "user",
    content: [
      {
        type: "text",
        text:
          `<undo_notice>\n` +
          `The previous turn's file edits were reverted by the user (/undo: ${entry.label}). ` +
          `Affected paths: ${fileList}.${divergedNote} ` +
          `Any earlier tool_result in this conversation that reported writing or editing ` +
          `these files is now STALE — the changes no longer exist on disk. Re-read any file ` +
          `before assuming its contents. ` +
          (shellReverted
            ? `Workspace file changes made by shell/MCP commands in that turn were reverted too; ` +
              `side effects outside the workspace files (git pushes, API calls, installed ` +
              `packages, gitignored outputs) are NOT undone.\n`
            : `Note: only tracked workspace files are restored — side effects of shell/MCP/network ` +
              `operations (commands run, git pushes, API calls, deletes outside the tracked set) ` +
              `are NOT undone.\n`) +
          `</undo_notice>`,
      },
    ],
  };
  host.appendEvent(notice);
  await host.persistEvent(notice).catch(() => undefined);
  host.notify(notice);
  return { ...result, label: entry.label };
}

/** Revert one undo entry's files (per-file snapshot + workspace tree), move
 * it to the redo stack and persist the boundary. No transcript notice. */
async function revertUndoEntry(
  host: HistoryHost,
  entry: UndoEntry,
): Promise<{
  restored: string[];
  deleted: string[];
  shellReverted: boolean;
  diverged: string[];
}> {
  // Divergence guard: the after snapshot is the state the user last saw.
  // Anything that changed since carries THEIR work, not the agent's.
  const result = await rewindToSnapshot(host.cwd, entry.baselineId, {
    guardSnapshotId: entry.afterId,
  });
  // Delete files created during the turn (present in after, absent/tombstone in baseline).
  try {
    const afterPath = pathResolve(projectStatePath(host.cwd, "snapshots"), entry.afterId, "manifest.json");
    const beforePath = pathResolve(projectStatePath(host.cwd, "snapshots"), entry.baselineId, "manifest.json");
    if (existsSync(afterPath) && existsSync(beforePath)) {
      const after = JSON.parse(await readFile(afterPath, "utf-8")) as {
        files: Record<string, string>;
      };
      const before = JSON.parse(await readFile(beforePath, "utf-8")) as {
        files: Record<string, string>;
      };
      const { rm } = await import("node:fs/promises");
      const afterDir = pathResolve(projectStatePath(host.cwd, "snapshots"), entry.afterId);
      for (const rel of Object.keys(after.files)) {
        const prev = before.files[rel];
        if (!prev || prev === "__TOMBSTONE__") {
          const abs = pathResolve(host.cwd, rel);
          if (existsSync(abs)) {
            // The file was created in this turn — but if its bytes no longer
            // match the after snapshot, the user reshaped it since. Deleting
            // it would destroy their work: skip and report instead.
            const blobName = after.files[rel];
            if (blobName && blobName !== "__TOMBSTONE__") {
              try {
                const guardBytes = await readFile(pathResolve(afterDir, blobName));
                const current = await readFile(abs);
                if (!current.equals(guardBytes)) {
                  if (!result.diverged.includes(rel)) result.diverged.push(rel);
                  continue;
                }
              } catch {
                /* unreadable reference — fall through to the revert */
              }
            }
            await rm(abs, { force: true });
            if (!result.deleted.includes(rel)) result.deleted.push(rel);
          }
        }
      }
    }
  } catch {
    /* best-effort */
  }
  const shellReverted = await applyTreeSnapshot(host, entry, "undo", result);
  host.undoState.pushRedo(entry);
  await persistUndoBoundary(host, "undo", entry);
  return { ...result, shellReverted };
}

/** User prompts `/rewind` can go back to (oldest first). Sessions written
 * before `turnStart` existed fall back to "any user message that is not an
 * undo/redo notice or task boundary". */
export function rewindTargets(host: HistoryHost): Array<{ messageId: string; text: string; ts?: number | undefined }> {
  const history = visibleHistory(host.persisted);
  const hasMarks = history.some((e) => e.type === "message" && e.turnStart);
  const out: Array<{
    messageId: string;
    text: string;
    ts?: number | undefined;
  }> = [];
  for (const e of history) {
    if (e.type !== "message" || e.role !== "user") continue;
    const text = e.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    const isPrompt = hasMarks
      ? e.turnStart === true
      : !text.startsWith("<undo_notice>") && !text.startsWith("<redo_notice>") && !text.startsWith(TASK_BOUNDARY_MARKER);
    if (isPrompt) out.push({ messageId: e.id, text, ts: e.ts });
  }
  return out;
}

type UndoTrail = NonNullable<Extract<Event, { type: "rewind" }>["undoTrail"]>;

type RewindBranchPoint = {
  treeParent: string | null;
  linkParent: string | undefined;
};

function treeNodeIdForEvent(events: readonly Event[], event: Event): string | undefined {
  const tree = buildBranchTree(events);
  for (const id of tree.order) {
    if (tree.nodes.get(id)?.event === event) return id;
  }
  return typeof event.nodeId === "string" && event.nodeId.length > 0 ? event.nodeId : undefined;
}

/** Locate the visible event immediately before the rewound prompt. That event
 * becomes the rewind marker's tree parent; the causal link parent is the nearest
 * earlier event that participates in the link chain. */
function rewindBranchPoint(host: HistoryHost, from: number): RewindBranchPoint {
  const hidden = rewoundIndices(host.persisted);
  let parentIndex = -1;
  for (let i = from - 1; i >= 0; i--) {
    if (!hidden.has(i)) {
      parentIndex = i;
      break;
    }
  }
  let treeParent: string | null = null;
  if (parentIndex >= 0) {
    const parentEvent = host.persisted[parentIndex]!;
    const fullLog = host.allPersisted.length > 0 ? host.allPersisted : host.persisted;
    const nodeId = treeNodeIdForEvent(fullLog, parentEvent);
    if (!nodeId) throw new Error("Cannot rewind: the session branch metadata is inconsistent.");
    treeParent = nodeId;
  }
  let linkParent: string | undefined;
  for (let i = parentIndex; i >= 0; i--) {
    if (hidden.has(i)) continue;
    linkParent = linkIdForEvent(host.persisted[i]!);
    if (linkParent) break;
  }
  return { treeParent, linkParent };
}

function undoTrailFrom(host: HistoryHost, from: number): UndoTrail {
  const trail: UndoTrail = [];
  for (let i = from; i < host.persisted.length; i++) {
    const e = host.persisted[i]!;
    if (e.type !== "undo_boundary") continue;
    trail.push({
      action: e.action,
      baselineId: e.baselineId,
      afterId: e.afterId,
      label: e.label,
      ...(e.baseTree !== undefined ? { baseTree: e.baseTree } : {}),
      ...(e.afterTree !== undefined ? { afterTree: e.afterTree } : {}),
    });
  }
  return trail;
}

/**
 * Rewind the conversation to just before user prompt `toMessageId` (default:
 * the latest prompt): that prompt and everything after it leave both the
 * model view and the displayed history, and — unless `files: false` — the
 * file changes of those turns are reverted through the undo stack. The log
 * stays append-only: the rewind marker starts a new branch at the visible
 * parent of the target prompt. Returns the prompt text so a client can put it
 * back in the input box.
 */
export async function rewindConversation(
  host: HistoryHost,
  toMessageId?: string,
  opts: { files?: boolean | undefined } = {},
): Promise<{
  messageId: string;
  text: string;
  turns: number;
  restored: string[];
  deleted: string[];
  images?: import("@codepilot/contracts/blocks.js").ImageAttachment[] | undefined;
}> {
  if (host.readOnly) throw new Error("Cannot rewind a read-only session.");
  if (host.turns.isBusy()) throw new Error("Cannot rewind while a turn is running.");
  const targets = rewindTargets(host);
  const pos = toMessageId ? targets.findIndex((t) => t.messageId === toMessageId) : targets.length - 1;
  if (pos < 0) throw new Error(toMessageId ? `No prompt ${toMessageId} to rewind to.` : "Nothing to rewind.");
  const target = targets[pos]!;
  const from = host.persisted.findIndex((e) => e.type === "message" && e.id === target.messageId);
  if (from < 0) throw new Error(`Prompt ${target.messageId} is not present in the active branch.`);
  const branchPoint = rewindBranchPoint(host, from);

  const restored = new Set<string>();
  const deleted = new Set<string>();
  if (opts.files !== false) {
    const pushedAt = (u: UndoEntry): number => {
      for (let i = host.persisted.length - 1; i >= 0; i--) {
        const e = host.persisted[i]!;
        if (e.type === "undo_boundary" && e.action === "push" && e.baselineId === u.baselineId) return i;
      }
      return -1;
    };
    while (host.undoState.undoDepth() > 0 && pushedAt(host.undoState.peekUndo()!) > from) {
      const r = await revertUndoEntry(host, host.undoState.popUndo()!);
      r.restored.forEach((p) => {
        restored.add(p);
      });
      r.deleted.forEach((p) => {
        deleted.add(p);
      });
    }
  }

  // The rewound prompt's own attachments travel back with it: a client
  // restoring the prompt into its composer needs the images too, not just
  // the text — otherwise taking a message back silently drops them.
  const sourceEvent = host.persisted.find((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.id === target.messageId);
  const images = sourceEvent?.images;
  const undoTrail = undoTrailFrom(host, from);
  const marker: Event = {
    type: "rewind",
    toMessageId: target.messageId,
    files: opts.files !== false,
    ...(undoTrail.length > 0 ? { undoTrail } : {}),
    treeParent: branchPoint.treeParent,
  };
  const previousLink = host.lastPersistedLinkId;
  host.setLastPersistedLinkId(branchPoint.linkParent);
  try {
    await host.persistEvent(marker);
  } catch (err) {
    host.setLastPersistedLinkId(previousLink);
    throw err;
  }
  await host.lifecycle.reloadFromDisk();
  host.setEvents(liveTranscript(host.persisted));
  host.usageState.resetMeasurement();
  host.notify(marker);
  return {
    messageId: target.messageId,
    text: target.text,
    turns: targets.length - pos,
    restored: [...restored].filter((p) => !deleted.has(p)).sort(),
    deleted: [...deleted].sort(),
    ...(images && images.length > 0 ? { images } : {}),
  };
}

/**
 * Persist a `context_edit` control event: projection-time replacement (`text`)
 * or redaction (`null`) of an earlier message or tool result in the model
 * view. Append-only — the original event stays in the log; nothing is deleted.
 * The edit applies from the next turn; it rewrites mid-history content and so
 * busts the cached prompt prefix, same as rewind.
 */
export async function editContext(
  host: HistoryHost,
  target: string,
  replacement: string | null,
  opts: { reason?: string | undefined } = {},
): Promise<{ target: string; kind: "message" | "tool_result" }> {
  if (host.turns.isBusy()) throw new Error("Cannot edit context while a turn is running.");
  let kind: "message" | "tool_result" | undefined;
  for (const e of host.persisted) {
    if (e.type === "message" && e.id === target) kind = "message";
    else if (e.type === "tool_result" && e.toolCallId === target) kind ??= "tool_result";
  }
  if (!kind) {
    throw new Error(`No message or tool result '${target}' in this session.`);
  }
  const ev: Event = {
    type: "context_edit",
    target,
    replacement,
    reason: opts.reason,
  };
  await host.persistEvent(ev);
  // A projection-time edit rewrites the prefix an opaque native window covers.
  host.compactionState.setNativeWindow(null);
  host.notify(ev);
  return { target, kind };
}

/** Re-apply the last undone turn's file edits (`/redo`). */
export async function sessionRedo(host: HistoryHost): Promise<{
  restored: string[];
  deleted: string[];
  label: string;
  diverged: string[];
}> {
  const entry = host.undoState.popRedo();
  if (!entry) throw new Error("Nothing to redo.");
  // Symmetric guard: the baseline is what undo restored — anything that
  // changed since is the user's post-undo work, not re-appliable agent work.
  const result = await rewindToSnapshot(host.cwd, entry.afterId, {
    guardSnapshotId: entry.baselineId,
  });
  const shellReapplied = await applyTreeSnapshot(host, entry, "redo", result);
  host.undoState.pushUndo(entry);
  await persistUndoBoundary(host, "redo", entry);
  // Symmetric to undo: the edits are back on disk, so a prior undo_notice in
  // the transcript (which told the model the changes were gone) is now itself
  // stale. Append a reconciling notice so the next turn sees current state.
  const changed = [...new Set([...result.restored, ...result.deleted])].sort();
  const fileList = changed.length > 0 ? changed.join(", ") : "(no tracked files)";
  const notice: Event = {
    type: "message",
    id: `msg_${randomUUID()}`,
    role: "user",
    content: [
      {
        type: "text",
        text:
          `<redo_notice>\n` +
          `The previously undone turn's file edits were re-applied by the user (/redo: ${entry.label}). ` +
          `Those changes are back on disk. Affected paths: ${fileList}. If an earlier undo_notice ` +
          `said these files were reverted, that is no longer true. Re-read any file before ` +
          `assuming its contents. ` +
          (shellReapplied
            ? `Workspace file changes made by shell/MCP commands in that turn are back too; ` + `side effects outside the workspace files are not replayed.\n`
            : `Note: only tracked workspace files are re-applied — side effects of ` + `shell/MCP/network operations are not replayed.\n`) +
          `</redo_notice>`,
      },
    ],
  };
  host.appendEvent(notice);
  await host.persistEvent(notice).catch(() => undefined);
  host.notify(notice);
  return { ...result, label: entry.label };
}

/** Lazily open the shadow-git workspace tracker (null when git is unavailable,
 * the folder is too broad to snapshot, or `undoTracksShell` is off). */
export async function openWorkspaceTracker(host: HistoryHost): Promise<WorkspaceTracker | null> {
  if (host.undoState.tracker() === undefined) {
    host.undoState.setTracker(host.config.undoTracksShell === false || host.readOnly ? null : await WorkspaceTracker.open(host.cwd, host.id).catch(() => null));
  }
  const tracker = host.undoState.tracker();
  return tracker?.enabled ? tracker : null;
}

/** Revert (undo) or re-apply (redo) the whole-workspace delta of `entry`,
 * merging touched paths into `result`. Returns whether it applied; false
 * (fall back to per-file snapshots only) when the entry has no trees or the
 * shadow objects are gone. */
async function applyTreeSnapshot(
  host: HistoryHost,
  entry: UndoEntry,
  direction: "undo" | "redo",
  result: { restored: string[]; deleted: string[]; diverged: string[] },
): Promise<boolean> {
  if (!entry.baseTree || !entry.afterTree) return false;
  const tracker = await openWorkspaceTracker(host);
  if (!tracker) return false;
  const [from, target] = direction === "undo" ? [entry.afterTree, entry.baseTree] : [entry.baseTree, entry.afterTree];
  let changes: TreeChange[];
  try {
    changes = await tracker.changes(from, target);
    const safe: TreeChange[] = [];
    for (const change of changes) {
      const current = await readFile(pathResolve(host.cwd, change.path)).catch(() => null);
      const expected = await tracker.readPath(from, change.path);
      const restored = await tracker.readPath(target, change.path);
      const same = (left: Buffer | null, right: Buffer | null) => (left === null || right === null ? left === right : left.equals(right));
      // Per-file rewind may already have put this path back. A later user edit
      // matches neither the turn's end state nor the restore target.
      if (same(current, restored)) continue;
      if (!same(current, expected)) {
        if (!result.diverged.includes(change.path)) result.diverged.push(change.path);
        continue;
      }
      safe.push(change);
    }
    await tracker.restore(target, safe);
    changes = safe;
  } catch {
    return false;
  }
  for (const c of changes) {
    const list = c.inTarget ? result.restored : result.deleted;
    if (!list.includes(c.path)) list.push(c.path);
  }
  return true;
}

export type LabelHost = {
  history: Pick<import("./sessionDomains.js").SessionHistoryDomain, "getBranchTree">;
  readOnly: boolean;
  persistEvent(e: Event): Promise<void>;
};

/** Record a branch-node label as an append-only control event. The label is
 * projection metadata — it never enters the model transcript. */
export async function sessionSetLabelImpl(host: LabelHost, nodeId: string, label?: string): Promise<void> {
  if (host.readOnly) throw new Error("cannot label a read-only session");
  if (!(await host.history.getBranchTree()).nodes.has(nodeId)) {
    throw new Error(`branch node not found: ${nodeId}`);
  }
  await host.persistEvent({
    type: "label",
    targetNodeId: nodeId,
    label,
  } as Event);
}

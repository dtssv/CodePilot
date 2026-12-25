// Turn finalization: record the undo boundary for mutated files (pre-images
// plus shadow-git tree diff), reset turn-scoped state, then kick the follow-up
// drain, background pre-compaction, and the memory pipeline — all skipped when
// the turn was aborted, because an aborted turn is not a stable boundary.

import type { UndoEntry } from "./session-history.js";
import { persistUndoBoundary, type HistoryHost } from "./session-history.js";
import { createSnapshot, createSnapshotFromContents } from "@codepilot/session-store/snapshots.js";
import { endPromptSpan, type PromptSpan } from "./session-telemetry.js";
import {
  convertUnconsumedSteeringToFollowUps,
  drainAfterCancelIfWoken,
} from "./session-steer.js";
import type { PromptHost } from "./session-prompt-types.js";

export async function finalizeTurnExecution(host: PromptHost, promptSpan: PromptSpan): Promise<void> {
    // Record undo boundary when this turn mutated files (file tools, or any
    // workspace change the shadow-git tracker saw — bash/MCP included).
    let afterTree: string | null = null;
    let treeChanged = false;
    if (host.turnBaseTree && !host.cancelController?.signal.aborted) {
      try {
        afterTree = (await host.workspaceTracker?.capture()) ?? null;
        treeChanged = afterTree !== null && afterTree !== host.turnBaseTree;
      } catch {
        afterTree = null;
      }
    }
    if ((host.turnPreImages.size > 0 || treeChanged) && !host.cancelController?.signal.aborted) {
      try {
        const baselineId = await createSnapshotFromContents(
          host.cwd,
          host.turnPreImages,
          `pre-turn-${Date.now()}`,
          { sessionId: host.id },
        );
        const afterId = await createSnapshot(
          host.cwd,
          [...host.turnPreImages.keys()],
          `post-turn-${Date.now()}`,
          { sessionId: host.id },
        );
        const entry: UndoEntry = {
          baselineId,
          afterId,
          label: `turn ${host.undoStack.length + 1}`,
          ...(treeChanged && afterTree ? { baseTree: host.turnBaseTree!, afterTree } : {}),
        };
        host.undoStack.push(entry);
        host.redoStack = [];
        // Persist the boundary so `/undo` survives a reload. A control event:
        // not sent to the model, not shown in the transcript.
        await persistUndoBoundary(host as PromptHost & import("./session-history.js").HistoryHost, "push", entry);
        if (entry.baseTree) {
          await host.workspaceTracker?.pin(
            host.undoStack.flatMap((u) => (u.baseTree && u.afterTree ? [u.baseTree, u.afterTree] : [])),
          );
        }
      } catch {
        /* ignore snapshot failures */
      }
    }
    // The changed-files list is the snapshot diff, so a script or shell edit
    // shows up even when no file tool named the path.
    if (treeChanged && afterTree && host.turnBaseTree && host.workspaceTracker && !host.cancelController?.signal.aborted) {
      try {
        const files = await host.workspaceTracker.fileChanges(host.turnBaseTree, afterTree);
        if (files.length > 0) {
          const ev = { type: "workspace_files" as const, files };
          host.events.push(ev);
          await host.persistEvent(ev).catch(() => undefined);
          host.notify(ev);
        }
      } catch {
        /* the tool ledger still covers file-tool edits */
      }
    }
    host.turnPreImages = new Map();
    host.pendingWritePaths = new Map();
    host.turnBaseTree = null;
    host.turnTreePending = false;
    const turnAborted = host.cancelController?.signal.aborted === true;
    host.lastTurnAborted = turnAborted;
    host.cancelController = null;
 // Clear turn-scoped overrides so the session model + permission
 // grants resume on the user's next message.
    host.meta.clearTurnOverrides();
 // End the telemetry span (no-op when disabled).
    endPromptSpan(promptSpan);
    if (!turnAborted) {
      // A user steer that reached the lane after the loop's last drain missed
      // this run. Do not park it invisibly: converge it to prepared next-turn
      // input before the ordinary follow-up drain starts.
      convertUnconsumedSteeringToFollowUps(host);
      // Kick the next queued follow-up (if any) once we are no longer busy.
      void host.drainFollowUps();
    } else {
      drainAfterCancelIfWoken(host, () => void host.drainFollowUps());
    }
 // Turn-boundary pre-compaction: if tokens are in the soft band (approaching
 // the hard trigger but not there yet), compact in the background now — while
 // the history is frozen and the user is reading — so the next turn reuses it
 // for free instead of blocking on the small model. Fire-and-forget; the
 // fingerprint guard discards it if the next prompt changes the transcript.
    if (!turnAborted) void host.precomputeCompaction();
 // Fold this session's durable learnings into project memory in the
 // background (fire-and-forget, fail-soft): extract notes from the
 // transcript, then run a project-wide consolidation when its dual gate
 // (time since last run + accumulated drafts) is satisfied.
    if (!turnAborted) void host.runMemoryPipeline();
}

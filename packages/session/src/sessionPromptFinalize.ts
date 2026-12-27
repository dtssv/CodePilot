import type { PromptMutationsSlice, PromptOperationsSlice, PromptSessionSlice, PromptStateSlice, PromptDomainsSlice } from "./promptGroups.js";
// Turn finalization: record the undo boundary for mutated files (pre-images
// plus shadow-git tree diff), reset turn-scoped state, then kick the follow-up
// drain, background pre-compaction, and the memory pipeline — all skipped when
// the turn was aborted, because an aborted turn is not a stable boundary.

import type { UndoEntry } from "./sessionHistory.js";
import { persistUndoBoundary, type HistoryHost } from "./sessionHistory.js";
import { createSnapshot, createSnapshotFromContents } from "@codepilot/session-store/snapshots.js";
import { endPromptSpan, type PromptSpan } from "./sessionTelemetry.js";
import { convertUnconsumedSteeringToFollowUps, drainAfterCancelIfWoken } from "./sessionSteer.js";

export async function finalizeTurnExecution(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  pDomains: PromptDomainsSlice,
  promptSpan: PromptSpan,
): Promise<void> {
  // Record undo boundary when this turn mutated files (file tools, or any
  // workspace change the shadow-git tracker saw — bash/MCP included).
  let afterTree: string | null = null;
  let treeChanged = false;
  if (pCtx.undoState.baseTree() && !pState.cancelController?.signal.aborted) {
    try {
      afterTree = (await pCtx.undoState.tracker()?.capture()) ?? null;
      treeChanged = afterTree !== null && afterTree !== pCtx.undoState.baseTree();
    } catch {
      afterTree = null;
    }
  }
  if ((pCtx.undoState.preImageCount() > 0 || treeChanged) && !pState.cancelController?.signal.aborted) {
    try {
      const baselineId = await createSnapshotFromContents(pCtx.cwd, pCtx.undoState.preImages(), `pre-turn-${Date.now()}`, { sessionId: pCtx.id });
      const afterId = await createSnapshot(pCtx.cwd, pCtx.undoState.preImagePaths(), `post-turn-${Date.now()}`, { sessionId: pCtx.id });
      const entry: UndoEntry = {
        baselineId,
        afterId,
        label: `turn ${pCtx.undoState.undoDepth() + 1}`,
        ...(treeChanged && afterTree ? { baseTree: pCtx.undoState.baseTree()!, afterTree } : {}),
      };
      pCtx.undoState.pushUndo(entry);
      pCtx.undoState.clearRedo();
      // Persist the boundary so `/undo` survives a reload. A control event:
      // not sent to the model, not shown in the transcript.
      await persistUndoBoundary(pCtx as unknown as HistoryHost, "push", entry);
      if (entry.baseTree) {
        await pCtx.undoState.tracker()?.pin(pCtx.undoState.undoEntries().flatMap((u) => (u.baseTree && u.afterTree ? [u.baseTree, u.afterTree] : [])));
      }
    } catch {
      /* ignore snapshot failures */
    }
  }
  // The changed-files list is the snapshot diff, so a script or shell edit
  // shows up even when no file tool named the path.
  if (treeChanged && afterTree && pCtx.undoState.baseTree() && pCtx.undoState.tracker() && !pState.cancelController?.signal.aborted) {
    try {
      const files = await pCtx.undoState.tracker()!.fileChanges(pCtx.undoState.baseTree()!, afterTree);
      if (files.length > 0) {
        const ev = { type: "workspace_files" as const, files };
        pMut.appendEvent(ev);
        await pCtx.persistEvent(ev).catch(() => undefined);
        pCtx.notify(ev);
      }
    } catch {
      /* the tool ledger still covers file-tool edits */
    }
  }
  pCtx.undoState.endTurn();
  const turnAborted = pState.cancelController?.signal.aborted === true;
  pMut.setLastTurnAborted(turnAborted);
  pMut.setCancelController(null);
  // Clear turn-scoped overrides so the session model + permission
  // grants resume on the user's next message.
  pDomains.meta.clearTurnOverrides();
  // End the telemetry span (no-op when disabled).
  endPromptSpan(promptSpan);
  if (!turnAborted) {
    // A user steer that reached the lane after the loop's last drain missed
    // this run. Do not park it invisibly: converge it to prepared next-turn
    // input before the ordinary follow-up drain starts.
    convertUnconsumedSteeringToFollowUps(pCtx);
    // Kick the next queued follow-up (if any) once we are no longer busy.
    void pOps.drainFollowUps();
  } else {
    drainAfterCancelIfWoken(pCtx, () => void pOps.drainFollowUps());
  }
  // Turn-boundary pre-compaction: if tokens are in the soft band (approaching
  // the hard trigger but not there yet), compact in the background now — while
  // the history is frozen and the user is reading — so the next turn reuses it
  // for free instead of blocking on the small model. Fire-and-forget; the
  // fingerprint guard discards it if the next prompt changes the transcript.
  if (!turnAborted) void pOps.precomputeCompaction();
  // Fold this session's durable learnings into project memory in the
  // background (fire-and-forget, fail-soft): extract notes from the
  // transcript, then run a project-wide consolidation when its dual gate
  // (time since last run + accumulated drafts) is satisfied.
  if (!turnAborted) void pOps.runMemoryPipeline();
}

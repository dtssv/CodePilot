// start_new_task: let the model draw a task boundary — archive the current
// working context and continue with a clean slate. Model-invoked when the
// current task is finished and the next request is unrelated. Wires to
// Session.clearWorkingContext (force-summarises prior context; full
// transcript retained on disk); with no handle wired, degrades to no-op.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";

const schema = z.object({
  reason: z
    .string()
    .optional()
    .describe(
      "One short line on why the current task is complete and the next is " +
        "unrelated (e.g. 'finished the auth refactor; next request is about docs'). " +
        "Recorded on the boundary for the transcript.",
    ),
});

export interface StartNewTaskHandle {
  /** Archive current context; returns true if a boundary was actually drawn. */
  (reason?: string): Promise<boolean>;
}

export interface StartNewTaskTool extends ToolDef<typeof schema> {
  /** Wired by the session to Session.clearWorkingContext. */
  onStartNewTask?: StartNewTaskHandle | undefined;
}

export const startNewTaskTool: StartNewTaskTool = {
  name: "start_new_task",
  exposure: "deferred",
  description:
    "Archive the current conversation and continue with a clean slate when the current " +
    "task is DONE and the next request is UNRELATED. Prior work stays on disk but leaves " +
    "active context; memory files are kept, and old `art_*` refs may need re-spilling. " +
    "Do not use mid-task or when the next step builds on this work.",
  inputSchema: schema,
  permission: "read",
  permissionDomain: { kind: "content" },
  // Archiving is a one-way context mutation; a crash mid-archive must not
  // invite a blind second archive.
  replay: "never",
  // Read-tier for permissions, but archiving resets the context every other
  // in-flight tool result is about to join — it must never overlap peers.
  mayOverlap: () => false,
  hasSideEffects: () => true,
  async execute(input, _ctx) {
    // Read from `this`: the session registers a per-session COPY with its own
    // `onStartNewTask` wired, and the registry invokes `tool.execute(...)` so
    // `this` is that copy. (Reading the module singleton would miss the wiring.)
    const handle = (this as StartNewTaskTool).onStartNewTask;
    if (!handle) {
      return {
        content: "start_new_task is not available in this host; continue in the current context.",
      };
    }
    const cleared = await handle(input.reason);
    return {
      content: cleared
        ? "Context archived. The previous task's transcript is retained on disk for reference; " +
          "this is now a clean slate. Proceed with the next task from the user's latest message."
        : "Nothing to archive yet (no prior task context). Continue normally.",
    };
  },
};

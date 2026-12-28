/**
 * Plays a fixed list of model responses through a real session. With a task's
 * own reference it proves the task solvable; with anything else it proves the
 * checks reject a wrong run.
 */
import { createSession, type ChatProvider } from "@codepilot/core";
import type { EvalTask, ReferenceStep } from "../plan.js";
import { SessionHostRunner } from "./sessionHost.js";

type StreamOptions = Parameters<ChatProvider["stream"]>[0];
type StreamItem = ReturnType<ChatProvider["stream"]> extends AsyncIterable<infer T> ? T : never;

/** Headings a compaction summary must have to be accepted. */
const SUMMARY = ["Goals", "Concepts", "Key files", "Errors", "Done", "Pending", "Current", "Up next", "Critical"]
  .map((title) => `## ${title}\n- Nothing beyond the conversation so far.`)
  .join("\n");

function lastToolResult(opts: StreamOptions): string {
  const results = opts.messages.flatMap((m) => m.content.flatMap((b) => (b.type === "tool_result" ? [b.content] : [])));
  return results.at(-1) ?? "";
}

class ReferenceProvider implements ChatProvider {
  readonly name = "reference";
  readonly defaultModel = "reference";
  readonly smallModel = "reference";
  private next = 0;

  constructor(private readonly steps: readonly ReferenceStep[]) {}

  async *stream(opts: StreamOptions): AsyncIterable<StreamItem> {
    if (opts.auxiliary) {
      yield { kind: "text_delta", messageId: "side", text: SUMMARY };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    const index = this.next++;
    const step = this.steps[index];
    if (!step) throw new Error(`the reference has ${this.steps.length} steps; the session asked for another`);
    const turn = typeof step === "function" ? step(lastToolResult(opts)) : step;
    const messageId = `m_${index}`;
    if ("text" in turn) {
      yield { kind: "text_delta", messageId, text: turn.text };
      yield { kind: "done", finishReason: "stop" };
    } else {
      const toolCall = {
        type: "tool_use" as const,
        id: `call_${index}`,
        name: turn.tool,
        input: turn.input,
      };
      yield { kind: "tool_call", messageId, toolCall };
      yield { kind: "done", finishReason: "tool_use" };
    }
  }
}

export function createReferenceRunner(stepsFor: (task: EvalTask) => readonly ReferenceStep[] = (task) => task.reference): SessionHostRunner {
  return new SessionHostRunner("reference", (workspaceDir, task) =>
    createSession({
      cwd: workspaceDir,
      // Eval tasks exercise agent behavior, not host sandbox availability
      // (which differs across CI runners); sandbox enforcement has its own
      // dedicated suites.
      config: { permissionMode: "yolo", sandbox: { mode: "off" }, ...task.config },
      model: "reference",
      provider: new ReferenceProvider(stepsFor(task)),
      pluginRuntimes: false,
    }),
  );
}

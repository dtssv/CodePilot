// Scripted deterministic provider for behavior-level session tests. Each
// stream() call consumes one script step — a static reply or a function of
// the captured request — so multi-turn tool loops are assertable end to end
// with no network. Every request is captured in `calls` for wire assertions.

import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

export interface FauxReply {
  /** Assistant text for this step. */
  text?: string;
  /** Tool calls the model emits this step (turn continues through execution). */
  toolCalls?: Array<{ id?: string; name: string; input?: unknown }>;
  /** When set, the stream ends in an error event instead of completion. */
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export type FauxStep = FauxReply | ((req: StreamChatOptions, callIndex: number) => FauxReply);

export class FauxProvider implements ChatProvider {
  readonly name = "faux";
  readonly defaultModel = "faux";
  readonly smallModel = "faux";
  readonly calls: StreamChatOptions[] = [];
  /** stream() invocations beyond the script length — test scaffolding bugs
   * surface here rather than as hangs. */
  extraCalls = 0;
  private readonly steps: FauxStep[];
  private toolCallSeq = 0;

  /** Aux traffic (title generation, memory recall, compaction) uses the
   * session's small model — model names other than this one get a canned
   * reply WITHOUT consuming a script step, keeping steps aligned with the
   * scripted turns they describe. */
  readonly mainModel = "faux-main";

  constructor(steps: FauxStep[]) {
    this.steps = [...steps];
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    if (opts.model !== this.mainModel) {
      yield { kind: "text_delta", messageId: "faux_aux", text: "faux-aux" };
      yield { kind: "usage", usage: { input: 1, output: 1 } };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    const callIndex = this.calls.length;
    this.calls.push(opts);
    const step = this.steps[callIndex];
    if (step === undefined) {
      this.extraCalls += 1;
    }
    const reply: FauxReply =
      step === undefined
        ? { text: "" }
        : typeof step === "function"
          ? step(opts, callIndex)
          : step;
    const messageId = `faux_m${callIndex}`;
    if (reply.error) {
      yield { kind: "error", message: reply.error };
      return;
    }
    if (reply.text) {
      yield { kind: "text_delta", messageId, text: reply.text };
    }
    for (const call of reply.toolCalls ?? []) {
      this.toolCallSeq += 1;
      yield {
        kind: "tool_call",
        messageId,
        toolCall: {
          type: "tool_use",
          id: call.id ?? `faux_call_${this.toolCallSeq}`,
          name: call.name,
          input: call.input ?? {},
        },
      };
    }
    yield {
      kind: "usage",
      usage: { input: reply.inputTokens ?? 100, output: reply.outputTokens ?? 20 },
    };
    yield { kind: "done", finishReason: reply.toolCalls?.length ? "tool_use" : "stop" };
  }
}

/** Flatten every text part of every message in one captured request — wire
 * assertions search the haystack, not the message layout. */
export function wireText(req: StreamChatOptions): string {
  return req.messages
    .flatMap((m) => m.content)
    .filter((c): c is { type: "text"; text: string } => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

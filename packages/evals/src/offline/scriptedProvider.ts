/** Deterministic in-process ChatProvider used by offline eval corpora. */
import type { ChatProvider, StreamEvent } from "@codepilot/core";

type StreamOptions = Parameters<ChatProvider["stream"]>[0];

export type ScriptedStep = { text: string } | { tool: string; input: unknown; text?: string };

export type ScriptedStepFactory = (opts: StreamOptions, index: number, auxiliary: boolean) => ScriptedStep | undefined | Promise<ScriptedStep | undefined>;

export const SUMMARY_TEXT = [
  "## Goals",
  "- Keep the deterministic scenario on track.",
  "## Concepts",
  "- (none)",
  "## Key files",
  "- (none)",
  "## Errors",
  "- (none)",
  "## Done",
  "- (none)",
  "## Pending",
  "- (none)",
  "## Current",
  "- (none)",
  "## Up next",
  "- (none)",
  "## Critical",
  "- preserve the release branch fact",
].join("\n");

export class ScriptedProvider implements ChatProvider {
  readonly name = "scripted";
  readonly defaultModel: string;
  readonly smallModel: string;
  readonly calls: StreamOptions[] = [];
  private index = 0;

  constructor(
    private readonly steps: readonly ScriptedStep[] | ScriptedStepFactory,
    private readonly opts: { model?: string; auxiliaryText?: string } = {},
  ) {
    this.defaultModel = opts.model ?? "mock-model";
    this.smallModel = this.defaultModel;
  }

  async *stream(opts: StreamOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    if (opts.auxiliary) {
      yield { kind: "text_delta", messageId: `aux_${this.calls.length}`, text: this.opts.auxiliaryText ?? SUMMARY_TEXT };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    const current = this.index++;
    const step = typeof this.steps === "function" ? await this.steps(opts, current, false) : this.steps[current];
    const msgId = `m_${current}`;
    if (!step) {
      yield { kind: "text_delta", messageId: msgId, text: "Done." };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    if ("tool" in step) {
      if (step.text) yield { kind: "text_delta", messageId: msgId, text: step.text };
      yield {
        kind: "tool_call",
        messageId: msgId,
        toolCall: {
          type: "tool_use",
          id: `call_${current}`,
          name: step.tool,
          input: step.input,
        },
      };
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: msgId, text: step.text };
    yield { kind: "done", finishReason: "stop" };
  }
}

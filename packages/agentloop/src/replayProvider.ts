/**
 * Keyless transcript replay — a `ChatProvider` replaying a recorded session for
 * deterministic tests without an API key. Each `prompt` maps to the next
 * assistant message; tool calls run against real tools (use a temp dir).
 */
import { readFile } from "node:fs/promises";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { ToolUseBlock, UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";

/**
 * A ChatProvider that replays assistant turns from a saved session JSONL.
 */
export class ReplayProvider implements ChatProvider {
  readonly name = "replay";
  readonly defaultModel: string;
  readonly smallModel: string;
  private turns: ReplayTurn[] = [];
  private cursor = 0;
  private loading: Promise<void>;
  private loadError: unknown = null;

  /**
   * @param transcriptPath Path to a `.jsonl` session file (one JSON event
   * per line), or the raw JSONL text.
   */
  constructor(transcriptPathOrText: string, opts: { model?: string | undefined; isRawText?: boolean | undefined } = {}) {
    this.defaultModel = opts.model ?? "replay-model";
    this.smallModel = opts.model ?? "replay-model";
    // The load promise is retained and awaited by the first stream() call:
    // silently swallowing a read failure here would misreport a missing or
    // unreadable transcript as "transcript exhausted" (an honest completion),
    // and reading `turns` before the load settles races even valid files.
    this.loading = this._load(transcriptPathOrText, opts.isRawText ?? false).catch((err) => {
      this.loadError = err;
    });
  }

  private async _load(src: string, isRawText: boolean): Promise<void> {
    const text = isRawText ? src : await readFile(src, "utf-8");
    const events: Event[] = [];
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        events.push(JSON.parse(trimmed) as Event);
      } catch {
        /* skip malformed lines */
      }
    }
    this.turns = extractReplayTurns(events);
  }

  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    if (opts.auxiliary) {
      yield {
        kind: "error",
        message: "keyless replay does not model auxiliary host model calls",
      };
      return;
    }
    await this.loading;
    if (this.loadError) {
      const detail = this.loadError instanceof Error ? this.loadError.message : String(this.loadError);
      yield {
        kind: "error",
        message: `replay transcript failed to load: ${detail}`,
      };
      return;
    }
    const messageId = `replay_${this.cursor}`;
    const turn = this.turns[this.cursor];
    this.cursor++;

    if (!turn) {
      yield {
        kind: "text_delta",
        messageId,
        text: "(replay transcript exhausted)",
      };
      yield { kind: "usage", usage: { input: 0, output: 0 } };
      yield { kind: "done", finishReason: "stop" };
      return;
    }

    // Emit text deltas (one chunk per text block for simplicity).
    for (const block of turn.textBlocks) {
      yield { kind: "text_delta", messageId, text: block };
    }
    // Emit tool calls.
    for (const tc of turn.toolCalls) {
      yield {
        kind: "tool_call",
        messageId,
        toolCall: tc,
      };
    }
    // Emit usage (zeroed — this is a replay).
    yield { kind: "usage", usage: turn.usage };
    yield {
      kind: "done",
      finishReason: turn.toolCalls.length > 0 ? "tool_use" : "stop",
    };
  }

  /** Number of replayable turns loaded from the transcript. */
  turnCount(): number {
    return this.turns.length;
  }

  /** Reset the replay cursor to the beginning. */
  reset(): void {
    this.cursor = 0;
  }
}

interface ReplayTurn {
  textBlocks: string[];
  toolCalls: ToolUseBlock[];
  usage: UsageInfo;
}

/**
 * Extract replayable assistant turns from a session event log. Each assistant
 * `message` event with text and/or tool_use blocks becomes one turn; tool_result
 * events are skipped (the agent loop produces those by executing tools).
 */
export function extractReplayTurns(events: Event[]): ReplayTurn[] {
  const turns: ReplayTurn[] = [];
  for (const e of events) {
    if (e.type !== "message" || e.role !== "assistant") continue;
    const textBlocks: string[] = [];
    const toolCalls: ToolUseBlock[] = [];
    for (const b of e.content) {
      if (b.type === "text") textBlocks.push(b.text);
      else if (b.type === "tool_use") toolCalls.push(b);
    }
    if (textBlocks.length === 0 && toolCalls.length === 0) continue;
    turns.push({
      textBlocks,
      toolCalls,
      usage: { input: 0, output: 0 },
    });
  }
  return turns;
}

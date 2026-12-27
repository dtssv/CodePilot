import type { Event } from "@codepilot/contracts/events.js";
import type { ToolDef, ToolResult } from "@codepilot/kernel/types.js";

interface ToolReplayCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultReplay {
  execute(call: ToolReplayCall, tool: ToolDef): Promise<ToolResult>;
  readonly remaining: number;
}

interface RecordedToolResult extends ToolReplayCall {
  result: ToolResult;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

/** Strict tool-result playback derived from the durable transcript. It replaces
 * leaf tool bodies after permission/hooks/validation, preserving governance
 * while making replay independent of filesystem/network side effects. */
export class ToolResultReplayFixture implements ToolResultReplay {
  private readonly entries = new Map<string, RecordedToolResult>();

  constructor(entries: readonly RecordedToolResult[]) {
    for (const entry of entries) {
      if (this.entries.has(entry.id)) {
        throw new Error(`duplicate tool call id in replay fixture: ${entry.id}`);
      }
      this.entries.set(entry.id, entry);
    }
  }

  get remaining(): number {
    return this.entries.size;
  }

  async execute(call: ToolReplayCall): Promise<ToolResult> {
    const entry = this.entries.get(call.id);
    if (!entry) {
      throw new Error(`tool replay fixture has no recorded result for ${call.name} (${call.id})`);
    }
    if (entry.name !== call.name) {
      throw new Error(`tool replay fixture mismatch for ${call.id}: expected ${entry.name}, got ${call.name}`);
    }
    if (stableJson(entry.input) !== stableJson(call.input)) {
      throw new Error(`tool replay fixture input mismatch for ${call.name} (${call.id})`);
    }
    this.entries.delete(call.id);
    return { ...entry.result };
  }
}

export function deriveToolResultReplayFixture(events: readonly Event[]): ToolResultReplayFixture {
  const calls = new Map<string, ToolReplayCall>();
  const order: string[] = [];
  for (const event of events) {
    if (event.type === "tool_call") {
      if (!calls.has(event.id)) {
        calls.set(event.id, {
          id: event.id,
          name: event.name,
          input: event.input,
        });
        order.push(event.id);
      }
      continue;
    }
    if (event.type !== "message" || event.role !== "assistant") continue;
    for (const block of event.content) {
      if (block.type !== "tool_use") continue;
      if (!calls.has(block.id)) {
        calls.set(block.id, {
          id: block.id,
          name: block.name,
          input: block.input,
        });
        order.push(block.id);
      }
    }
  }

  const results = new Map<string, Extract<Event, { type: "tool_result" }>>();
  for (const event of events) {
    if (event.type === "tool_result") results.set(event.toolCallId, event);
  }

  const entries: RecordedToolResult[] = [];
  for (const id of order) {
    const call = calls.get(id);
    const result = results.get(id);
    if (!call || !result) continue;
    entries.push({
      ...call,
      result: {
        content: result.content,
        ...(result.isError !== undefined ? { isError: result.isError } : {}),
        ...(result.artifactRef !== undefined ? { artifactRef: result.artifactRef } : {}),
        ...(result.images !== undefined ? { images: result.images } : {}),
      },
    });
  }
  return new ToolResultReplayFixture(entries);
}

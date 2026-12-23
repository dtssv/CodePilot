/**
 * DOM transcript materialization adapter. The shared engine owns fold control
 * flow; this module owns web-only rendering enrichment (diff extraction and
 * request timing) while preserving it across row rewrites.
 */

import { createTranscriptProjectionAdapter, domTranscriptProjectionPolicy, materializeDomPlainTranscriptRow } from "@codepilot/ui-kit";
import { fileChangeFromManifest, fileChangeFromToolCall, isFileMutation } from "./diff.js";
import { readFilesWrittenManifest } from "@codepilot/contracts/fileWrites.js";
import type { ToolSkeleton } from "@codepilot/ui-kit";
import type { Event } from "@codepilot/contracts/events.js";

/**
 * Change-card input for one tool row. Direct mutations derive from the call
 * input; writes nested inside a code_mode execution only become knowable when
 * its result lands, so those derive from the result event's filesWritten
 * manifest instead — the same `{tool, input}` shape either way.
 */
function changeForTool(
  tool: ToolSkeleton,
  event: Event,
): ReturnType<typeof fileChangeFromToolCall> {
  if (isFileMutation(tool.name)) {
    return fileChangeFromToolCall(tool.name, tool.input);
  }
  if (
    tool.name === "code_mode" &&
    event.type === "tool_result" &&
    event.toolCallId === tool.id
  ) {
    return fileChangeFromManifest(readFilesWrittenManifest(event.structuredContent));
  }
  return null;
}
import type { MessageRow, Row, ToolRow } from "./rows.js";

export interface WebTranscriptPlatform {
  requestStartedAt?: number;
  pendingRequest?: { ttftMs?: number; durationMs?: number };
}

export const webTranscriptProjection = createTranscriptProjectionAdapter<Row, WebTranscriptPlatform>({
  policy: domTranscriptProjectionPolicy,

  materializeMessage(skeleton, context): Row | undefined {
    const prev = context.previous?.kind === "message" ? context.previous.msg : undefined;
    const streamingDelta = context.event.type === "message_delta";
    const terminalMessage = context.event.type === "message";
    const msg: MessageRow = {
      ...skeleton.message,
      images: skeleton.message.images ?? prev?.images,
      files: skeleton.message.files ?? prev?.files,
      firstTokenAt:
        prev?.firstTokenAt ?? (streamingDelta && skeleton.message.streaming ? context.at : undefined),
      requestStartedAt:
        prev?.requestStartedAt ??
        (streamingDelta && skeleton.message.streaming ? context.platform?.requestStartedAt : undefined),
      requestTiming:
        terminalMessage && skeleton.message.role === "assistant"
          ? context.platform?.pendingRequest ?? prev?.requestTiming
          : prev?.requestTiming,
    };
    return { kind: "message", at: context.at, msg };
  },

  materializeTool(skeleton, context): Row | undefined {
    const prev = context.previous?.kind === "tool" ? context.previous.tool : undefined;
    // `prev.change` wins once computed so rewrites never lose the card; when
    // it is still absent (code_mode results land after the input-time pass)
    // the current event gets another chance to yield it.
    const change = prev?.change ?? changeForTool(skeleton.tool, context.event);
    const tool: ToolRow = { ...skeleton.tool, change };
    return { kind: "tool", at: context.at, tool };
  },

  materializePlain: materializeDomPlainTranscriptRow,
});

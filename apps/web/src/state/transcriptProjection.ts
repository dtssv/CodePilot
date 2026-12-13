/**
 * DOM transcript materialization adapter. The shared engine owns fold control
 * flow; this module owns web-only rendering enrichment (diff extraction and
 * request timing) while preserving it across row rewrites.
 */

import { createTranscriptProjectionAdapter, domTranscriptProjectionPolicy, materializeDomPlainTranscriptRow } from "@codepilot/ui-kit";
import { fileChangeFromToolCall, isFileMutation } from "./diff.js";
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
    const change = prev
      ? prev.change
      : isFileMutation(skeleton.tool.name)
        ? fileChangeFromToolCall(skeleton.tool.name, skeleton.tool.input)
        : null;
    const tool: ToolRow = { ...skeleton.tool, change };
    return { kind: "tool", at: context.at, tool };
  },

  materializePlain: materializeDomPlainTranscriptRow,
});

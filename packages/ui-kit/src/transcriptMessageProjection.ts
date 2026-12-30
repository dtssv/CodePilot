/** Message and tool-result folding for the shared transcript projection. */

import type { Event, ImageAttachment } from "@codepilot/contracts";
import { contentReasoning, contentText, toolResultBlocks, toolUseBlocks } from "./messageContent.js";
import {
  appendSkeleton,
  findLastMessageIndex,
  findLastToolIndex,
  finishToolSkeleton,
  insertSkeleton,
  prepareRows,
  skeletonAt,
  writeSkeleton,
} from "./transcriptRowOps.js";
import type { MessageSkeleton, SkeletonRowContext, ToolSkeleton, TranscriptProjectionAdapter } from "./transcriptProjectionTypes.js";
import { createToolInputStream, feedToolInputStream } from "./toolInputStream.js";

/** Earliest already-projected tool row named by this assistant message. */
function firstToolIndexForMessage<R, P>(rows: R[], event: Extract<Event, { type: "message" }>, adapter: TranscriptProjectionAdapter<R, P>): number {
  let first = -1;
  for (const use of toolUseBlocks(event.content)) {
    const index = findLastToolIndex(rows, use.id, adapter);
    if (index >= 0 && (first < 0 || index < first)) first = index;
  }
  return first;
}

/** Fold one partial-input fragment into the tool row it belongs to, creating
 * a pre-seal streaming row when the first fragment arrives. Rows already
 * carrying the sealed input ignore late fragments: the seal is authoritative. */
export function projectToolInputDelta<R, P>(
  rows: R[],
  event: Extract<Event, { type: "message_delta" }>,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
): R[] {
  if (event.delta.type !== "tool_input_json") return rows;
  const delta = event.delta;
  const index = findLastToolIndex(rows, delta.toolCallId, adapter);
  if (index >= 0) {
    const skeleton = skeletonAt(rows, index, adapter);
    if (skeleton?.kind !== "tool") return rows;
    const existing = skeleton.tool;
    if (existing.input !== undefined || existing.status !== "streaming") return rows;
    const stream = existing.inputStream ?? createToolInputStream();
    const tool: ToolSkeleton = {
      ...existing,
      ...(existing.name === "" && delta.toolName !== undefined ? { name: delta.toolName } : {}),
      inputStream: feedToolInputStream(stream, delta.partialJson),
    };
    return writeSkeleton(rows, index, { kind: "tool", tool }, adapter, context);
  }
  const stream = feedToolInputStream(createToolInputStream(), delta.partialJson);
  const tool: ToolSkeleton = {
    id: delta.toolCallId,
    name: delta.toolName ?? "",
    input: undefined,
    status: "streaming",
    startedAt: context.at,
    inputStream: stream,
  };
  return appendSkeleton(prepareRows(rows, adapter, context.replay), { kind: "tool", tool }, adapter, context);
}

export function projectMessageDelta<R, P>(
  rows: R[],
  event: Extract<Event, { type: "message_delta" }>,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
): R[] {
  if (event.delta.type === "tool_input_json") return projectToolInputDelta(rows, event, adapter, context);
  if (event.delta.type !== "text" && event.delta.type !== "reasoning") return rows;
  const next = prepareRows(rows, adapter, context.replay);
  const index = findLastMessageIndex(next, event.messageId, adapter);
  if (index >= 0) {
    const skeleton = skeletonAt(next, index, adapter);
    if (skeleton?.kind !== "message") return next;
    const current = skeleton.message;
    // A terminal message already carries the authoritative full text. Late or
    // replayed deltas for the same id must not append the streamed text a
    // second time (for example after a reconnect overlaps live and replayed
    // events).
    if (!current.streaming) return next;
    const message: MessageSkeleton =
      event.delta.type === "reasoning"
        ? {
            ...current,
            reasoning: (current.reasoning ?? "") + event.delta.text,
          }
        : { ...current, text: current.text + event.delta.text };
    return writeSkeleton(next, index, { kind: "message", message }, adapter, context);
  }
  const message: MessageSkeleton = {
    id: event.messageId,
    role: "assistant",
    text: event.delta.type === "text" ? event.delta.text : "",
    ...(event.delta.type === "reasoning" ? { reasoning: event.delta.text } : {}),
    streaming: true,
  };
  return appendSkeleton(next, { kind: "message", message }, adapter, context);
}

export function projectToolResultIntoRows<R, P>(
  rows: R[],
  result: {
    toolCallId: string;
    name: string;
    content: string;
    isError?: boolean | undefined;
    artifactRef?: string | undefined;
    images?: ImageAttachment[] | undefined;
  },
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
): { rows: R[]; tool: ToolSkeleton } {
  const at = context.at;
  const index = findLastToolIndex(rows, result.toolCallId, adapter);
  if (index >= 0) {
    const skeleton = skeletonAt(rows, index, adapter);
    if (skeleton?.kind === "tool") {
      const tool = finishToolSkeleton(skeleton.tool, result, at);
      return {
        rows: writeSkeleton(rows, index, { kind: "tool", tool }, adapter, context),
        tool,
      };
    }
  }
  const tool: ToolSkeleton = {
    id: result.toolCallId,
    name: result.name,
    input: undefined,
    status: result.isError ? "error" : "ok",
    result: result.content,
    artifactRef: result.artifactRef,
    images: result.images,
    finishedAt: at,
  };
  return {
    rows: appendSkeleton(rows, { kind: "tool", tool }, adapter, context),
    tool,
  };
}

export function projectMessage<R, P>(
  rows: R[],
  event: Extract<Event, { type: "message" }>,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
): {
  rows: R[];
  message?: MessageSkeleton | undefined;
  inlineTools: ToolSkeleton[];
} {
  let next = prepareRows(rows, adapter, context.replay);
  const text = event.displayAs ?? contentText(event.content);
  const reasoning = contentReasoning(event.content);
  const base: MessageSkeleton = {
    id: event.id,
    role: event.role,
    text,
    ...(reasoning ? { reasoning } : {}),
    streaming: false,
    ...(event.model !== undefined ? { model: event.model } : {}),
    ...(event.steer ? { steer: true } : {}),
    ...(event.images !== undefined ? { images: event.images } : {}),
    ...(event.files !== undefined ? { files: event.files } : {}),
  };
  let projected: MessageSkeleton | undefined;

  if (event.role === "user") {
    const index = findLastMessageIndex(next, event.id, adapter);
    if (index >= 0) {
      next = writeSkeleton(next, index, { kind: "message", message: base }, adapter, context);
    } else {
      next = appendSkeleton(next, { kind: "message", message: base }, adapter, context);
    }
    projected = base;
  } else {
    const index = findLastMessageIndex(next, event.id, adapter);
    if (index >= 0) {
      const existingSkeleton = skeletonAt(next, index, adapter);
      const existing = existingSkeleton?.kind === "message" ? existingSkeleton.message : undefined;
      const merged: MessageSkeleton = {
        ...base,
        // Reconnects can drop deltas; the terminal event is authoritative —
        // except for a tool-only message, where empty terminal text must not
        // erase the partial text the user already saw.
        text: base.text || existing?.text || "",
        reasoning: base.reasoning || existing?.reasoning,
        model: base.model ?? existing?.model,
      };
      next = writeSkeleton(next, index, { kind: "message", message: merged }, adapter, context);
      projected = merged;
    } else if (text !== "" || reasoning !== "" || (event.images?.length ?? 0) > 0 || (event.files?.length ?? 0) > 0) {
      // Durable logs persist tool_call while the stream is open and the
      // assistant message only after it ends. Replay therefore sees the
      // tools first; place the message that produced them back in front.
      const insertAt = firstToolIndexForMessage(next, event, adapter);
      next =
        insertAt >= 0
          ? insertSkeleton(next, insertAt, { kind: "message", message: base }, adapter, context)
          : appendSkeleton(next, { kind: "message", message: base }, adapter, context);
      projected = base;
    }
  }

  // Inline tool blocks are a provider-wire fallback path. Durable standalone
  // tool_call/tool_result events win because these inserts are idempotent.
  const inlineTools: ToolSkeleton[] = [];
  for (const use of toolUseBlocks(event.content)) {
    const existingIndex = findLastToolIndex(next, use.id, adapter);
    if (existingIndex >= 0) {
      const existing = skeletonAt(next, existingIndex, adapter);
      // A result-only row (history tail split, or a result that landed first)
      // already occupies this id. The message still carries the call input;
      // without this fill the expanded shell card renders the command as empty.
      if (existing?.kind === "tool" && existing.tool.input === undefined && use.input !== undefined) {
        const tool: ToolSkeleton = {
          ...existing.tool,
          name: existing.tool.name || use.name,
          input: use.input,
        };
        next = writeSkeleton(next, existingIndex, { kind: "tool", tool }, adapter, context);
        inlineTools.push(tool);
      }
      continue;
    }
    const tool: ToolSkeleton = {
      id: use.id,
      name: use.name,
      input: use.input,
      status: "running",
      startedAt: context.at,
    };
    next = appendSkeleton(next, { kind: "tool", tool }, adapter, context);
    inlineTools.push(tool);
  }
  for (const result of toolResultBlocks(event.content)) {
    const projectedResult = projectToolResultIntoRows(
      next,
      {
        toolCallId: result.toolCallId,
        name: result.name ?? "(tool result)",
        content: result.content,
        isError: result.isError,
        artifactRef: result.artifactRef,
      },
      adapter,
      context,
    );
    next = projectedResult.rows;
    inlineTools.push(projectedResult.tool);
  }
  return { rows: next, message: projected, inlineTools };
}

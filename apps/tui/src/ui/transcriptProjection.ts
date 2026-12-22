/**
 * Terminal transcript materialization adapter. The shared engine owns event
 * folding; this module owns terminal-only row facts such as compact input
 * summaries, categories, targets, diff counts, and nested sub-agent rows.
 */

import { createTranscriptProjectionAdapter, materializeTerminalPlainTranscriptRow, terminalTranscriptProjectionPolicy } from "@codepilot/ui-kit";
import type { ToolSkeleton } from "@codepilot/ui-kit";
import { changeCounts, toolCategory, toolTarget } from "./theme.js";
import { summarizeInput } from "./stateCore.js";
import type { Row, SubagentRun, ToolRow } from "./stateCore.js";

function closeFinishedSubagents(
  subagents: SubagentRun[] | undefined,
  status: "streaming" | "running" | "ok" | "error",
  finishedAt: number | undefined,
): SubagentRun[] | undefined {
  if (status === "running" || status === "streaming" || subagents === undefined) return subagents;
  return subagents.map((run) =>
    run.state === "running"
      ? { ...run, state: status === "error" ? "failed" : "ok", finishedAt }
      : run,
  );
}

export function newTuiToolRow(id: string, name: string, input: unknown, at?: number): ToolRow {
  return {
    id,
    name,
    inputSummary: summarizeInput(name, input),
    category: toolCategory(name),
    target: toolTarget(input),
    ...changeCounts(name, input),
    status: "running",
    startedAt: at ?? Date.now(),
    input,
  };
}

export function finishTuiToolRow(
  tool: ToolRow,
  result: { content: string; isError?: boolean; artifactRef?: string },
  at?: number,
): ToolRow {
  const finishedAt = at ?? Date.now();
  return {
    ...tool,
    resultText: result.content,
    resultIsError: result.isError,
    artifactRef: result.artifactRef,
    status: result.isError ? "error" : "ok",
    finishedAt,
    liveOutput: undefined,
    subagents: closeFinishedSubagents(
      tool.subagents,
      result.isError ? "error" : "ok",
      finishedAt,
    ),
  };
}

function materializeTool(
  tool: ToolSkeleton,
  previous: ToolRow | undefined,
): ToolRow {
  const input = tool.input !== undefined ? tool.input : previous?.input;
  const counts = input !== undefined ? changeCounts(tool.name, input) : undefined;
  return {
    id: tool.id,
    name: tool.name,
    inputSummary:
      input !== undefined ? summarizeInput(tool.name, input) : previous?.inputSummary ?? "",
    category: toolCategory(tool.name),
    target:
      input !== undefined
        ? toolTarget(input)
        : tool.inputStream?.path ?? previous?.target ?? "",
    added: counts?.added ?? previous?.added,
    removed: counts?.removed ?? previous?.removed,
    startedAt: tool.startedAt ?? previous?.startedAt,
    finishedAt: tool.finishedAt,
    resultText: tool.result,
    resultIsError: tool.result !== undefined ? tool.status === "error" : previous?.resultIsError,
    artifactRef: tool.artifactRef,
    permission: tool.permission,
    status: tool.status,
    liveOutput: tool.liveOutput,
    inputStream: tool.inputStream,
    input,
    subagents: closeFinishedSubagents(previous?.subagents, tool.status, tool.finishedAt),
  };
}

export const tuiTranscriptProjection = createTranscriptProjectionAdapter<Row>({
  policy: terminalTranscriptProjectionPolicy,

  materializeMessage(skeleton, context): Row | undefined {
    if (skeleton.message.role === "user") {
      return {
        kind: "user",
        id: skeleton.message.id,
        text: skeleton.message.text,
        ...(skeleton.message.steer ? { steer: true } : {}),
      };
    }
    const prev = context.previous?.kind === "assistant" ? context.previous.msg : undefined;
    const content =
      context.event.type === "message" && context.event.id === skeleton.message.id
        ? context.event.content
        : prev?.blocks;
    return {
      kind: "assistant",
      msg: {
        ...skeleton.message,
        ...(content !== undefined ? { blocks: content } : {}),
      },
    };
  },

  materializeTool(skeleton, context): Row | undefined {
    return {
      kind: "tool",
      tool: materializeTool(
        skeleton.tool,
        context.previous?.kind === "tool" ? context.previous.tool : undefined,
      ),
    };
  },

  materializePlain: materializeTerminalPlainTranscriptRow,
});

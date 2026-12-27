/**
 * Transcript composition: visibility rules, row dispatch, the main view.
 * Split from TranscriptView.tsx.
 */

import React from "react";
import { Box } from "ink";
import { Text } from "./safeText.js";
import { hasVisibleAssistantContent } from "@codepilot/ui-kit";
import { type Row, type SubagentRun } from "./state.js";
import { brand, color, glyph, shortPath } from "./theme.js";
import { AssistantItem, NoticeItem, PlanItem, UserItem } from "./transcriptMessageItems.js";
import { ToolItem, isCollapsible } from "./transcriptToolRows.js";

/** Rows that never render anything (bookkeeping only). */
export function isVisibleRow(row: Row): boolean {
  switch (row.kind) {
    case "usage":
      return false;
    case "assistant":
      return hasVisibleAssistantContent(row.msg.text) || !!row.msg.reasoning?.trim();
    case "tool":
      return row.tool.category !== "plan";
    default:
      return true;
  }
}

export interface RowView {
  /** Expanded state; `undefined` keeps the row's own default. */
  open?: boolean;
  focused?: boolean;
  /** The window renders each sub-agent run as its own row, so the parent card
   * must not print them again. */
  runsNested?: boolean;
}

export function TranscriptItem({
  row,
  live = false,
  maxLines,
  view,
}: {
  row: Row;
  live?: boolean;
  /** Live only: cap for streaming text so the redrawn region stays short. */
  maxLines?: number;
  /** Window state: expanded/focused. Omitted for one-shot renders. */
  view?: RowView;
}): React.ReactElement | null {
  switch (row.kind) {
    case "user":
      return <UserItem text={row.text} steer={row.steer} />;
    case "assistant":
      return <AssistantItem msg={row.msg} maxLines={live ? maxLines : undefined} open={view?.open} focused={view?.focused} />;
    case "tool":
      return row.tool.category === "plan" ? null : (
        <ToolItem tool={row.tool} live={live} open={view?.open} focused={view?.focused} runsNested={view?.runsNested} />
      );
    case "plan":
      return <PlanItem steps={row.plan} open={view?.open} focused={view?.focused} />;
    case "usage":
      return null;
    default:
      return <NoticeItem row={row} view={view} />;
  }
}

/* ---------------- welcome ---------------- */

export function WelcomeBanner({
  version,
  model,
  providerId,
  cwd,
  agentMode,
  permissionMode,
  connection,
  environment,
  width,
}: {
  version: string;
  model?: string;
  providerId?: string;
  cwd: string;
  agentMode: string;
  permissionMode: string;
  connection?: string;
  /** Server-computed environment line (search/sandbox posture), rendered
   * through the shared ui-kit projection — absent before the first remote
   * fetch settles. */
  environment?: string;
  width: number;
}): React.ReactElement {
  const mode = agentMode === "plan" ? "Plan" : agentMode === "chat" ? "Ask" : "Agent";
  // No surrounding box: a bordered card competes with the prompt below it for
  // the eye and costs four lines of chrome. A logo line plus a hairline rule
  // separates the header from the conversation just as clearly.
  const inner = Math.max(32, Math.min(width - 2, 78));
  const label = (s: string): React.ReactElement => <Text color={color.faint}>{s.padEnd(7)}</Text>;
  return (
    <Box flexDirection="column" paddingX={1} marginTop={1} marginBottom={1} width={inner}>
      <Box marginBottom={1}>
        <Text bold>
          <Text color={brand[0]}>{glyph.logo} </Text>
          <Text color={brand[0]}>Code</Text>
          <Text color={brand[2]}>Pilot</Text>
        </Text>
        <Text color={color.faint}> v{version}</Text>
        <Box flexGrow={1} />
        <Text color={color.accent}>{mode}</Text>
        <Text color={color.faint}>
          {" "}
          {glyph.dot} {permissionMode}
        </Text>
        {connection ? (
          <Text color={color.faint}>
            {" "}
            {glyph.dot} {connection}
          </Text>
        ) : null}
      </Box>
      <Text>
        {label("model")}
        {providerId ? (
          <Text color={color.faint}>
            {providerId} {glyph.dot}{" "}
          </Text>
        ) : null}
        <Text>{model ?? "not configured — run /connect"}</Text>
      </Text>
      <Text>
        {label("folder")}
        <Text>{shortPath(cwd)}</Text>
      </Text>
      {environment ? (
        <Text>
          {label("env")}
          <Text color={color.faint}>{environment}</Text>
        </Text>
      ) : null}
      {/* A drawn box border, not a repeated string: the rule then follows the
          box's real content width instead of overflowing it and wrapping. */}
      <Box marginTop={1} borderStyle="single" borderTop={false} borderLeft={false} borderRight={false} borderColor={color.edge} width="100%" />
      <Box marginTop={1}>
        <Text color={color.faint}>
          / commands {glyph.dot} @ files {glyph.dot} ⇧⇥ mode {glyph.dot} ^O details {glyph.dot} ^C stop
        </Text>
      </Box>
    </Box>
  );
}

/** Last `n` lines of streaming markdown, reopening a code fence cut in half. */
export function tailMarkdown(text: string, n: number): { text: string; hidden: number } {
  const lines = text.split("\n");
  if (lines.length <= n) return { text, hidden: 0 };
  const cut = lines.length - n;
  const head = lines.slice(0, cut);
  const fences = head.filter((l) => /^\s*(```|~~~)/.test(l)).length;
  const tail = lines.slice(cut);
  return {
    text: (fences % 2 === 1 ? "```\n" : "") + tail.join("\n"),
    hidden: cut,
  };
}

/** Whether a row has anything to fold away. */
export function isCollapsibleRow(row: Row): boolean {
  switch (row.kind) {
    case "tool":
      return isCollapsible(row.tool);
    case "assistant":
      return !!row.msg.reasoning?.trim();
    case "system_notice":
      return row.text.split("\n").filter((line) => line.trim().length > 0).length > 4;
    case "plan":
      return row.plan.length > 2;
    default:
      return false;
  }
}

/** Rows that show their body without the user asking. */
export function defaultOpen(row: Row): boolean {
  switch (row.kind) {
    case "plan":
      return true;
    case "tool":
      return row.tool.status === "running";
    default:
      return false;
  }
}

/** Sub-agent runs nested in a tool row, for the drill-down view. */
export function subagentRuns(row: Row): readonly SubagentRun[] {
  return row.kind === "tool" ? (row.tool.subagents ?? []) : [];
}

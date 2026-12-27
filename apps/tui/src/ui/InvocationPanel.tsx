// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Full-screen canonical invocation timeline. Input-free lifecycle metadata
 * only; `/` edits the same query syntax accepted by `/invocations`.
 *
 * Keyboard: ↑↓ j k select, PgUp PgDn jump, g/G first/last, / edit filter,
 * r refresh, Esc/q close.
 */

import type { ToolInvocationLedgerEntry, ToolInvocationOutcome } from "@codepilot/core";
import {
  buildToolInvocationTimelineScale,
  collapseToolInvocationCausalRows,
  parseToolInvocationLedgerQuery,
  selectToolInvocationCausalRows,
  type ToolInvocationCausalDisplayRow,
  type ToolInvocationCausalRow,
  toolInvocationLedgerEntryKey,
  toolInvocationTimelineSegment,
} from "@codepilot/session/invocationLedger.js";
import { Box, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { isEscape } from "./keys.js";
import { onTermMouse } from "./mouse.js";
import { Text } from "./safeText.js";
import { truncateToWidth } from "./textWidth.js";
import { color, glyph } from "./theme.js";

const PAD = 2;
const DETAIL_LINES = 9;

function outcomeColor(outcome: ToolInvocationOutcome): string | undefined {
  if (outcome === "ok") return color.success;
  if (outcome === "error" || outcome === "interrupted") return color.error;
  if (outcome === "rejected" || outcome === "unknown_outcome") return color.warn;
  return color.faint;
}

function provenance(row: ToolInvocationLedgerEntry): string {
  if (row.invocation?.source === "mcp") return `mcp:${row.invocation.mcpServer ?? "unknown"}`;
  if (row.invocation?.source === "plugin") return `plugin:${row.invocation.pluginName ?? "unknown"}`;
  return "builtin";
}

function time(ts: number | undefined): string {
  return ts === undefined ? "—" : new Date(ts).toLocaleTimeString();
}

function rowLine(causal: ToolInvocationCausalDisplayRow): string {
  const row = causal.entry;
  const parts = [
    row.name,
    `id ${row.invocationId}`,
    provenance(row),
    ...(row.durationMs !== undefined ? [`${row.durationMs}ms`] : []),
    ...(row.subagentSessionId ? [`subagent ${row.subagentSessionId}`] : []),
    ...(row.error ? [row.error.code] : []),
    ...(row.recordKind === "legacy" ? ["legacy"] : []),
    ...(causal.childCount > 0 ? [`${causal.childCount} child${causal.childCount === 1 ? "" : "ren"}`] : []),
    ...(causal.collapsed ? [`+${causal.hiddenDescendants} hidden`] : []),
    ...(causal.matched ? [] : ["context"]),
  ];
  const branch = causal.depth === 0 ? (causal.relation === "orphan" ? "! " : "") : causal.relation === "subagent" ? "→ " : "↳ ";
  return `${"  ".repeat(causal.depth)}${branch}${parts.join(" · ")}`;
}

function causality(causal: ToolInvocationCausalRow): string {
  const row = causal.entry;
  if (causal.relation === "orphan") {
    const missing = row.parentToolCallId ?? row.subagentParentToolCallId;
    return `orphan — parent ${missing ?? "unknown"} is outside the current evidence`;
  }
  if (row.parentToolCallId) return `nested child of ${row.parentToolCallId}`;
  if (row.subagentParentToolCallId) {
    return `spawned by ${row.subagentParentToolCallId} in ${row.subagentParentSessionId ?? "main"}`;
  }
  return "root";
}

function timelineBar(row: ToolInvocationLedgerEntry, scale: ReturnType<typeof buildToolInvocationTimelineScale>, width: number): string {
  if (!scale) return " ".repeat(width);
  const segment = toolInvocationTimelineSegment(row, scale);
  if (!segment) return " ".repeat(width);
  let left = Math.round((segment.leftPct / 100) * width);
  if (left >= width) left = width - 1;
  let bar = Math.max(1, Math.round((segment.widthPct / 100) * width));
  bar = Math.min(bar, width - left);
  return `${" ".repeat(left)}${"█".repeat(bar)}${" ".repeat(Math.max(0, width - left - bar))}`;
}

function DetailLine({ label, value, width }: { label: string; value: string; width: number }): React.ReactElement {
  return (
    <Box flexDirection="row">
      <Box width={13} flexShrink={0}>
        <Text color={color.info}>{label}</Text>
      </Box>
      <Text color={color.faint} wrap="truncate-end">
        {truncateToWidth(value, Math.max(4, width - 13))}
      </Text>
    </Box>
  );
}

function InvocationDetail({
  selectedCausal,
  selectedRow,
  inner,
}: {
  selectedCausal: ToolInvocationCausalDisplayRow | undefined;
  selectedRow: ToolInvocationLedgerEntry | undefined;
  inner: number;
}): React.ReactElement {
  if (!selectedRow || !selectedCausal) {
    return <Text color={color.faint}>{t("No invocation selected.")}</Text>;
  }
  return (
    <>
      <DetailLine label="name" value={`${selectedRow.name} · ${selectedRow.outcome}`} width={inner} />
      <DetailLine label="invocation" value={selectedRow.invocationId} width={inner} />
      <DetailLine label="causality" value={causality(selectedCausal)} width={inner} />
      <DetailLine label="children" value={String(selectedCausal.childCount)} width={inner} />
      <DetailLine label="provenance" value={provenance(selectedRow)} width={inner} />
      <DetailLine label="subagent" value={selectedRow.subagentSessionId ?? "—"} width={inner} />
      <DetailLine
        label="timing"
        value={`started ${time(selectedRow.startedAt)} · finished ${time(selectedRow.finishedAt)}${selectedRow.durationMs !== undefined ? ` · ${selectedRow.durationMs}ms` : ""}`}
        width={inner}
      />
      <DetailLine
        label="error"
        value={
          selectedRow.error ? `${selectedRow.error.code} · ${selectedRow.error.retryable ? "retryable" : "not retryable"} · ${selectedRow.error.origin}` : "—"
        }
        width={inner}
      />
      <DetailLine label="record" value={`${selectedRow.recordKind}${selectedCausal.matched ? "" : " · context"}`} width={inner} />
    </>
  );
}

export function InvocationPanel({
  entries,
  args,
  width,
  height,
  onClose,
  onRefresh,
}: {
  entries: readonly ToolInvocationLedgerEntry[];
  args?: string;
  width: number;
  height: number;
  onClose(): void;
  onRefresh?(): void | Promise<void>;
}): React.ReactElement {
  const [selected, setSelected] = React.useState(0);
  const [offset, setOffset] = React.useState(0);
  const [queryText, setQueryText] = React.useState(args ?? "");
  const [editingFilter, setEditingFilter] = React.useState(false);
  const [collapsedKeys, setCollapsedKeys] = React.useState<ReadonlySet<string>>(new Set());
  const inner = Math.max(16, width - PAD * 2);
  const listHeight = Math.max(3, height - DETAIL_LINES - 6);
  const query = parseToolInvocationLedgerQuery(queryText);
  const causalRows = selectToolInvocationCausalRows(entries, query);
  const rows = collapseToolInvocationCausalRows(causalRows, collapsedKeys);
  const timelineScale = buildToolInvocationTimelineScale(entries);
  const showTimeline = timelineScale !== undefined && inner >= 80;
  const selectedCausal = rows[Math.min(selected, Math.max(0, rows.length - 1))];
  const selectedRow = selectedCausal?.entry;

  React.useEffect(() => {
    if (rows.length === 0) {
      setSelected(0);
      setOffset(0);
      return;
    }
    if (selected >= rows.length) {
      const last = rows.length - 1;
      setSelected(last);
      setOffset((cur) => Math.min(cur, Math.max(0, last - listHeight + 1)));
    }
  }, [rows.length, selected, listHeight]);

  React.useEffect(() => {
    setSelected(0);
    setOffset(0);
  }, []);

  const move = (delta: number): void => {
    if (rows.length === 0) return;
    const next = Math.min(rows.length - 1, Math.max(0, selected + delta));
    setSelected(next);
    setOffset((cur) => {
      if (next < cur) return next;
      if (next >= cur + listHeight) return next - listHeight + 1;
      return cur;
    });
  };

  const toggleCollapsed = (): void => {
    const row = rows[selected];
    if (!row || row.childCount === 0) return;
    const key = toolInvocationLedgerEntryKey(row.entry);
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  useInput((ch, key) => {
    if (editingFilter) {
      if (key.return) setEditingFilter(false);
      else if (isEscape(ch, key)) {
        setEditingFilter(false);
        setQueryText("");
      } else if (key.backspace || key.delete) setQueryText((cur) => cur.slice(0, -1));
      else if (ch && !key.ctrl && !key.meta) setQueryText((cur) => cur + ch);
      return;
    }
    if (ch === "/") {
      setEditingFilter(true);
      return;
    }
    if (isEscape(ch, key) && queryText) {
      setQueryText("");
      return;
    }
    if (isEscape(ch, key) || ch === "q") {
      onClose();
      return;
    }
    if (key.return) {
      toggleCollapsed();
      return;
    }
    if (key.upArrow || ch === "k") move(-1);
    else if (key.downArrow || ch === "j") move(1);
    else if (key.pageUp) move(-Math.max(1, listHeight - 1));
    else if (key.pageDown) move(Math.max(1, listHeight - 1));
    else if (ch === "g") {
      setSelected(0);
      setOffset(0);
    } else if (ch === "G") {
      const last = Math.max(0, rows.length - 1);
      setSelected(last);
      setOffset(Math.max(0, last - listHeight + 1));
    } else if (ch === "r" && onRefresh) void onRefresh();
  });

  React.useEffect(
    () =>
      onTermMouse((e) => {
        if (e.action === "release" || editingFilter) return;
        if (e.button === "wheelUp") move(-3);
        else if (e.button === "wheelDown") move(3);
      }),
    // biome-ignore lint/correctness/useExhaustiveDependencies: trigger-only dependency re-runs the callback intentionally
    [editingFilter, move],
  );

  const counts = new Map<ToolInvocationOutcome, number>();
  for (const causal of rows) {
    if (causal.matched) counts.set(causal.entry.outcome, (counts.get(causal.entry.outcome) ?? 0) + 1);
  }
  const summary = (["ok", "error", "rejected", "interrupted", "unknown_outcome", "incomplete"] as const)
    .map((outcome) => `${outcome} ${counts.get(outcome) ?? 0}`)
    .join(" · ");
  const top = Math.min(offset, Math.max(0, rows.length - listHeight));
  const view = rows.slice(top, top + listHeight);
  const hint =
    rows.length === 0
      ? `${glyph.dot} esc close`
      : ` ${rows.length === 0 ? 0 : selected + 1}/${rows.length} ${glyph.dot} esc close ${glyph.dot} ↑↓/jk select ${glyph.dot} enter fold ${glyph.dot} / filter ${glyph.dot} r refresh`;

  return (
    <Box flexDirection="column" height={height} width="100%" overflow="hidden">
      <Box paddingX={PAD}>
        <Text color={color.accent} bold>
          {glyph.logo} Invocations
        </Text>
        <Box flexGrow={1} />
        <Text color={color.faint} wrap="truncate-end">
          {truncateToWidth(queryText ? `filter: ${queryText}` : summary, Math.max(10, inner / 2))}
        </Text>
      </Box>
      <Box paddingX={PAD}>
        <Text color={color.edge}>{"─".repeat(inner)}</Text>
      </Box>

      <Box flexDirection="column" height={listHeight} paddingX={PAD} flexShrink={0}>
        {view.map((causal, i) => {
          const row = causal.entry;
          const index = top + i;
          const active = index === selected;
          return (
            <Box key={toolInvocationLedgerEntryKey(row)} flexDirection="row">
              <Box width={12} flexShrink={0}>
                <Text inverse={active} color={outcomeColor(row.outcome)}>{` ${row.outcome} `}</Text>
              </Box>
              {showTimeline && (
                <Box width={12} flexShrink={0}>
                  <Text inverse={active} color={outcomeColor(row.outcome) ?? color.faint}>
                    {timelineBar(row, timelineScale, 10)}
                  </Text>
                </Box>
              )}
              <Text inverse={active} color={active ? undefined : causal.matched ? color.faint : color.edge} wrap="truncate-end">
                {truncateToWidth(rowLine(causal), Math.max(4, inner - (showTimeline ? 24 : 12)))}
              </Text>
            </Box>
          );
        })}
        {rows.length === 0 && <Text color={color.faint}>{t("No matching invocations.")}</Text>}
        {Array.from({ length: Math.max(0, listHeight - Math.max(1, view.length)) }, (_, i) => (
          <Text key={`pad-${i}`}> </Text>
        ))}
      </Box>

      <Box paddingX={PAD}>
        <Text color={color.edge}>{"─".repeat(inner)}</Text>
      </Box>
      <Box flexDirection="column" height={DETAIL_LINES} paddingX={PAD} flexShrink={0}>
        <InvocationDetail selectedCausal={selectedCausal} selectedRow={selectedRow} inner={inner} />
      </Box>
      <Box paddingX={PAD}>
        <Text color={editingFilter ? color.accent : color.faint} wrap="truncate-end">
          {editingFilter ? `/${queryText}` : hint}
        </Text>
      </Box>
    </Box>
  );
}

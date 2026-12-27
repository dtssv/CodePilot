// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Full-screen background sub-agent task center. Shows durable + live jobs,
 * with explicit refresh/wait/interrupt controls.
 *
 * Keyboard: ↑↓ j k select, PgUp PgDn jump, g/G first/last, r refresh,
 * w wait, x interrupt, Esc/q close.
 */

import type { BackgroundSubagentJob } from "@codepilot/core";
import { Box, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import { truncateToWidth } from "./textWidth.js";
import { color, glyph } from "./theme.js";

const PAD = 2;
const DETAIL_LINES = 10;

function statusColor(status: BackgroundSubagentJob["status"]): string | undefined {
  if (status === "ok") return color.success;
  if (status === "failed") return color.error;
  if (status === "interrupted") return color.warn;
  return color.info;
}

function statusIcon(status: BackgroundSubagentJob["status"]): string {
  if (status === "ok") return glyph.ok;
  if (status === "failed") return glyph.fail;
  if (status === "interrupted") return glyph.warn;
  return glyph.active;
}

function age(job: BackgroundSubagentJob): string {
  const start = job.startedAt;
  if (start === undefined) return "—";
  const end = job.finishedAt ?? Date.now();
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  return `${Math.floor(secs / 60)}m${secs % 60}s`;
}

function line(job: BackgroundSubagentJob, width: number): string {
  const seq = job.runSeq !== undefined ? `#${job.runSeq}` : "—";
  const live = job.live ? "live" : job.status === "running" ? "stale" : "done";
  const text = `${seq} ${job.sessionId} [${job.status}] ${age(job)} ${live} — ${job.objective}`;
  return truncateToWidth(text.replace(/\s+/g, " "), width);
}

function Detail({ label, value, width }: { label: string; value: string; width: number }): React.ReactElement {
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

export function BackgroundTasksPanel({
  jobs,
  width,
  height,
  onClose,
  onRefresh,
  onWait,
  onInterrupt,
}: {
  jobs: readonly BackgroundSubagentJob[];
  width: number;
  height: number;
  onClose(): void;
  onRefresh(): void | Promise<void>;
  onWait(job: BackgroundSubagentJob): void | Promise<void>;
  onInterrupt(job: BackgroundSubagentJob): void | Promise<void>;
}): React.ReactElement {
  const [selected, setSelected] = React.useState(0);
  const [offset, setOffset] = React.useState(0);
  const [busy, setBusy] = React.useState<string | null>(null);
  const inner = Math.max(16, width - PAD * 2);
  const listHeight = Math.max(3, height - DETAIL_LINES - 6);
  const selectedJob = jobs[Math.min(selected, Math.max(0, jobs.length - 1))];

  React.useEffect(() => {
    if (selected >= jobs.length) {
      const last = Math.max(0, jobs.length - 1);
      setSelected(last);
      setOffset((cur) => Math.min(cur, Math.max(0, last - listHeight + 1)));
    }
  }, [jobs.length, selected, listHeight]);

  const move = (delta: number): void => {
    if (jobs.length === 0) return;
    const next = Math.min(jobs.length - 1, Math.max(0, selected + delta));
    setSelected(next);
    setOffset((cur) => {
      if (next < cur) return next;
      if (next >= cur + listHeight) return next - listHeight + 1;
      return cur;
    });
  };

  const run = async (label: string, fn: () => void | Promise<void>): Promise<void> => {
    if (busy) return;
    setBusy(label);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  useInput((ch, key) => {
    if (isEscape(ch, key) || ch === "q") {
      onClose();
      return;
    }
    if (key.upArrow || ch === "k") return move(-1);
    if (key.downArrow || ch === "j") return move(1);
    if (key.pageUp) return move(-listHeight);
    if (key.pageDown) return move(listHeight);
    if (ch === "g") {
      setSelected(0);
      setOffset(0);
      return;
    }
    if (ch === "G") {
      const last = Math.max(0, jobs.length - 1);
      setSelected(last);
      setOffset(Math.max(0, last - listHeight + 1));
      return;
    }
    if (ch === "r") {
      void run("refreshing…", onRefresh);
      return;
    }
    if (ch === "w" && selectedJob?.status === "running" && selectedJob.live) {
      void run(`waiting for ${selectedJob.sessionId}…`, () => onWait(selectedJob));
      return;
    }
    if (ch === "x" && selectedJob?.status === "running" && selectedJob.live) {
      void run(`interrupting ${selectedJob.sessionId}…`, () => onInterrupt(selectedJob));
    }
  });

  const visible = jobs.slice(offset, offset + listHeight);
  const running = jobs.filter((j) => j.status === "running").length;
  const summary = selectedJob?.summary?.trim() ?? "";
  const summaryLines = summary
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(0, 3);

  return (
    <Box flexDirection="column" width={width} height={height} paddingX={PAD}>
      <Box marginTop={1} justifyContent="space-between">
        <Text color={color.accent} bold>
          {t("Background sub-agents")}
        </Text>
        <Text color={color.faint}>
          {jobs.length} total · {running} running
        </Text>
      </Box>
      <Text color={color.faint}>↑↓ select · r refresh · w wait · x interrupt · Esc close</Text>
      <Box flexDirection="column" marginTop={1} minHeight={listHeight}>
        {visible.length === 0 ? (
          <Text color={color.faint}>{t("No background sub-agents in this session.")}</Text>
        ) : (
          visible.map((job, i) => {
            const idx = offset + i;
            const active = idx === selected;
            return (
              <Text key={`${job.sessionId}:${job.runSeq ?? 0}`} inverse={active} color={active ? undefined : statusColor(job.status)}>
                {active ? "› " : "  "}
                {statusIcon(job.status)} {line(job, inner - 4)}
              </Text>
            );
          })
        )}
      </Box>
      <Box flexDirection="column" borderStyle="round" borderColor={color.edge} paddingX={1} marginTop={1}>
        {selectedJob ? (
          <>
            <Detail label="session" value={selectedJob.sessionId} width={inner} />
            <Detail label="status" value={`${selectedJob.status}${selectedJob.live ? " · live" : ""}`} width={inner} />
            <Detail label="run" value={`#${selectedJob.runSeq ?? "—"} · parent ${selectedJob.parentToolCallId || "—"}`} width={inner} />
            <Detail label="objective" value={selectedJob.objective.replace(/\s+/g, " ")} width={inner} />
            <Detail label="steps" value={selectedJob.steps !== undefined ? String(selectedJob.steps) : "—"} width={inner} />
            {summaryLines.length > 0 ? (
              <Box flexDirection="column" marginTop={1}>
                <Text color={color.info}>summary</Text>
                {summaryLines.map((l, i) => (
                  <Text key={i} color={color.faint} wrap="truncate-end">
                    {truncateToWidth(l, inner - 4)}
                  </Text>
                ))}
              </Box>
            ) : null}
            {selectedJob.status === "running" && !selectedJob.live ? (
              <Text color={color.warn}>not owned by this process; reload reconciliation will mark dead writers interrupted</Text>
            ) : null}
          </>
        ) : (
          <Text color={color.faint}>{t("Nothing selected.")}</Text>
        )}
      </Box>
      {busy ? <Text color={color.info}>{busy}</Text> : null}
    </Box>
  );
}

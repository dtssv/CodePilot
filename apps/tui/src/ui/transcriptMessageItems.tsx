// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Message-type leaf renderers: user/assistant/thinking/notice/plan items.
 * Split from TranscriptView.tsx.
 */

import { type PlanStep } from "@codepilot/core";
import {
  attemptRowCopy,
  compactionAnnotation,
  compactionTitle,
  errorRecoveryCopy,
  formatCopy,
  hasVisibleAssistantContent,
  noticeKindLabel,
  retryRowCopy,
} from "@codepilot/ui-kit";
import { Box, useStdout } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { type TokenKind } from "./highlight.js";
import { Markdown } from "./Markdown.js";
import { Text } from "./safeText.js";
import { type MessageRow, type Row, type ToolRow } from "./state.js";
import { padToWidth, wrapLine } from "./textWidth.js";
import { color, formatDuration, glyph, oneLine, syntax } from "./theme.js";
import { planProgress } from "./transcript.js";
import type { RowView } from "./transcriptCore.js";
import { tailMarkdown } from "./transcriptCore.js";

export const SYNTAX_COLOR: Record<TokenKind, string | undefined> = {
  plain: undefined,
  comment: syntax.comment,
  string: syntax.string,
  number: syntax.number,
  keyword: syntax.keyword,
};

/* ---------------- user / assistant ---------------- */

export function UserItem({ text, steer }: { text: string; steer?: boolean }): React.ReactElement {
  const { stdout } = useStdout();
  if (steer) {
    return (
      <Box marginTop={1} flexDirection="row">
        <Text color={color.accent} dimColor>
          ✶{" "}
        </Text>
        <Box flexGrow={1} flexShrink={1}>
          <Text color={color.accent} dimColor>
            inject ·{" "}
          </Text>
          <Text dimColor>{text.trim() || " "}</Text>
        </Box>
      </Box>
    );
  }
  // Full-width surface band: the user prompt is the turn boundary, so it gets
  // the one strong background in the transcript. Each line is
  // padded to the terminal width — Ink paints backgrounds per Text, not per Box.

  const width = Math.max(20, (stdout.columns || 80) - 1);
  // Pre-wrap so long prompts keep every word: each visual row gets the band,
  // continuations align under the text (past the glyph gutter).
  const inner = width - 2;
  const rows: string[] = [];
  (text.trim() || " ").split("\n").forEach((logical, li) => {
    const pieces = wrapLine(logical, inner);
    pieces.forEach((piece, pi) => {
      rows.push(`${li === 0 && pi === 0 ? `${glyph.user} ` : "  "}${piece}`);
    });
  });
  return (
    <Box marginTop={1} flexDirection="column">
      {rows.map((row, i) => (
        <Text key={i} backgroundColor={color.surface} bold wrap="truncate-end">
          {padToWidth(row, width)}
        </Text>
      ))}
    </Box>
  );
}

export function AssistantItem({ msg, maxLines, open, focused }: { msg: MessageRow; maxLines?: number; open?: boolean; focused?: boolean }): React.ReactElement {
  const streaming = msg.streaming;
  const body = maxLines !== undefined ? tailMarkdown(msg.text, Math.max(3, maxLines)) : { text: msg.text, hidden: 0 };
  const reasoning = msg.reasoning?.trim() ?? "";
  const showText = hasVisibleAssistantContent(msg.text);
  return (
    <Box marginTop={1} flexDirection="column">
      {reasoning ? <ThinkingItem text={reasoning} live={streaming && !showText} open={open} focused={focused} /> : null}
      {showText ? (
        <Box flexDirection="row">
          <Text color={focused ? color.accent : color.accent}>{focused ? "▸" : glyph.assistant} </Text>
          <Box flexDirection="column" flexGrow={1} flexShrink={1} width="100%">
            {body.hidden > 0 ? <Text color={color.faint}>… {body.hidden} lines above</Text> : null}
            {streaming && maxLines !== undefined ? (
              <LivePlain text={body.text} />
            ) : (
              <Markdown dimColor={false} final={!streaming}>
                {body.text}
              </Markdown>
            )}
          </Box>
        </Box>
      ) : null}
    </Box>
  );
}

/** Streaming tail rendered as hard-wrapped plain lines. Avoids Ink/yoga wrap
 * edge cases on CJK that can make a frame one column wider than the terminal
 * and scroll blank lines into scrollback. */
function LivePlain({ text }: { text: string }): React.ReactElement {
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 8);
  const lines: string[] = [];
  for (const logical of text.split("\n")) {
    for (const piece of wrapLine(logical, width)) lines.push(piece);
  }
  return (
    <Box flexDirection="column">
      {lines.map((l, i) => (
        <Text key={i}>{l || " "}</Text>
      ))}
    </Box>
  );
}

function ThinkingItem({ text, live, open = false, focused = false }: { text: string; live: boolean; open?: boolean; focused?: boolean }): React.ReactElement {
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  // Settled rows collapse to ONE quiet line — a dim excerpt inline instead of a
  // separate preview row, so finished reasoning stops costing vertical space.
  // Live rows keep the streaming tail (progress is the point).
  const shown = open ? lines : live ? lines.slice(-2) : [];
  const more = lines.length - shown.length;
  const excerpt = !open && !live && lines.length > 0 ? ` — ${lines[0]!.slice(0, 60)}${lines[0]!.length > 60 ? "…" : ""}` : "";
  return (
    <Box flexDirection="column" marginBottom={0}>
      <Text color={focused ? color.accent : color.faint} italic wrap="truncate-end">
        {open ? "▾" : "▸"} ✻ Thinking{focused ? " · ↵ open" : ""}
        {more > 0 && !open ? ` · ${more} lines` : ""}
        {excerpt}
      </Text>
      {shown.length > 0 ? (
        <Box paddingLeft={2} flexDirection="column">
          {shown.map((l, i) => (
            <Text key={i} color={color.faint} italic wrap="truncate-end">
              {l}
            </Text>
          ))}
        </Box>
      ) : null}
      {open && more > 0 ? (
        <Box paddingLeft={2}>
          <Text color={color.faint}>… {more} more lines</Text>
        </Box>
      ) : null}
    </Box>
  );
}

/* ---------------- tools ---------------- */

const BLINK = ["●", "○"];

export function useTick(active: boolean, ms: number): number {
  const [n, setN] = React.useState(0);
  React.useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((i) => i + 1), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return n;
}

export function StatusDot({ status, live }: { status: ToolRow["status"]; live: boolean }): React.ReactElement {
  const tick = useTick(live && (status === "running" || status === "streaming"), 500);
  if (status === "streaming") return <Text color={color.info}>{BLINK[tick % 2]}</Text>;
  if (status === "running") return <Text color={color.accent}>{BLINK[tick % 2]}</Text>;
  // ✓/✗ read at a glance in a dense transcript where three dot shapes do not.
  if (status === "error") return <Text color={color.remove}>{glyph.fail}</Text>;
  return <Text color={color.add}>{glyph.ok}</Text>;
}

export function elapsed(tool: Pick<ToolRow, "startedAt" | "finishedAt" | "status">, now: number): string {
  if (!tool.startedAt) return "";
  const end = tool.finishedAt ?? (tool.status === "running" ? now : undefined);
  if (end === undefined) return "";
  const ms = end - tool.startedAt;
  return ms >= 100 ? formatDuration(ms) : "";
}

/* ---------------- plan & notices ---------------- */

export function PlanItem({ steps, open = true, focused = false }: { steps: PlanStep[]; open?: boolean; focused?: boolean }): React.ReactElement {
  const { done, total } = planProgress(steps);
  const shown = open ? steps : steps.filter((s) => s.status !== "completed");
  const folded = steps.length - shown.length;
  return (
    <Box marginTop={1} flexDirection="column">
      <Text>
        <Text color={focused ? color.accent : color.info}>{focused ? "▸ " : "▤ "}</Text>
        <Text bold>{t("Plan")}</Text>
        <Text color={color.faint}>
          {" "}
          {done}/{total} done
        </Text>
        <Text color={color.faint}>
          {"  "}
          {open ? "▾" : "▸"}
          {folded > 0 ? ` ${folded} hidden` : ""}
        </Text>
      </Text>
      <Box flexDirection="column" paddingLeft={2}>
        {shown.map((s) => (
          <Text key={s.id}>
            {s.status === "completed" ? (
              <Text color={color.add}>{glyph.ok} </Text>
            ) : s.status === "in_progress" ? (
              <Text color={color.accent}>{glyph.active} </Text>
            ) : (
              <Text color={color.faint}>{glyph.pending} </Text>
            )}
            <Text
              color={s.status === "completed" ? color.faint : s.status === "in_progress" ? color.accent : undefined}
              bold={s.status === "in_progress"}
              strikethrough={s.status === "completed"}
            >
              {s.title}
            </Text>
          </Text>
        ))}
      </Box>
    </Box>
  );
}

type NoticeRow = Exclude<Row, { kind: "user" | "assistant" | "tool" | "plan" | "usage" }>;

function SystemNoticeItem({ row, view }: { row: Extract<NoticeRow, { kind: "system_notice" }>; view?: RowView }): React.ReactElement | null {
  // Completion notices are noise next to the wake-up turn's own report —
  // the detail lives in the task center / sub-agent view.
  if (row.noticeKind === "background_subagent_completion") return null;
  // Shell-job completions are the wake-up mechanism, not user-facing
  // information — the reaction turn reports the outcome in prose.
  // Media completions stay: the notice is what carries the result paths.
  if (row.noticeKind === "background_job_completion" && !row.mediaKind) return null;
  const lines = row.text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const expanded = view?.open === true;
  const cap = expanded ? 24 : 4;
  const preview = lines.slice(0, cap);
  const hidden = Math.max(0, lines.length - preview.length);
  const label = noticeKindLabel(row.noticeKind);
  return (
    <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={color.accent} paddingX={1}>
      <Text color={color.accent} bold>
        {glyph.dot} {label}
      </Text>
      {preview.map((line, i) => (
        <Text key={i} color={i === 0 ? undefined : color.faint}>
          {oneLine(line, 160)}
        </Text>
      ))}
      {hidden > 0 ? (
        <Text color={color.faint}>
          … {hidden} more line{hidden === 1 ? "" : "s"}
          {expanded ? " (capped)" : ""}
        </Text>
      ) : null}
    </Box>
  );
}

function GoalNoticeItem({ row }: { row: Extract<NoticeRow, { kind: "goal" }> }): React.ReactElement {
  const cap = row.maxRounds ? `/${row.maxRounds}` : "";
  const head =
    row.status === "running"
      ? `${glyph.active} Goal · round ${row.round}${cap} · running…`
      : row.status === "completed"
        ? `${glyph.ok} Goal · completed after round ${row.round}${cap}`
        : row.status === "blocked"
          ? `${glyph.warn} Goal · blocked at round ${row.round}${cap}`
          : `${glyph.warn} Goal · round limit (${row.round}${cap})`;
  const tint = row.status === "completed" ? color.add : row.status === "running" ? color.accent : color.warn;
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color={tint}>{head}</Text>
      {row.detail ? <Text color={color.faint}> {oneLine(row.detail, 120)}</Text> : null}
    </Box>
  );
}

function TeamNoticeItem({ row }: { row: Extract<NoticeRow, { kind: "team" }> }): React.ReactElement {
  const tint =
    row.msgKind === "assignment"
      ? color.info
      : row.msgKind === "conclusion"
        ? color.add
        : row.msgKind === "conflict"
          ? color.warn
          : row.msgKind === "summary"
            ? color.accent
            : color.faint;
  const full = row.msgKind === "assignment" || row.msgKind === "conflict";
  const lines = row.text.split("\n");
  const body = full ? row.text : lines.slice(0, 2).join("\n") + (lines.length > 2 ? `\n… ${lines.length - 2} more lines` : "");
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color={tint}>
        ⇄ {row.msgKind ?? "msg"} {glyph.dot} {row.from} {glyph.arrow} {row.to}
      </Text>
      <Box marginLeft={2}>
        <Text color={color.faint}>{body}</Text>
      </Box>
    </Box>
  );
}

export function NoticeItem({ row, view }: { row: NoticeRow; view?: RowView }): React.ReactElement | null {
  switch (row.kind) {
    case "attempt": {
      const copy = attemptRowCopy(row.attempt);
      return (
        <Box marginTop={1}>
          <Text color={color.faint}>
            {glyph.dot} {formatCopy(copy.template, copy.params)}
          </Text>
        </Box>
      );
    }
    case "retry": {
      const copy = retryRowCopy(row);
      return (
        <Box marginTop={1}>
          <Text color={color.warn}>
            {glyph.retry} {formatCopy(copy.template, copy.params)}
          </Text>
        </Box>
      );
    }
    case "error":
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={row.recoverable ? color.warn : color.remove} paddingX={1}>
          <Text color={row.recoverable ? color.warn : color.remove} bold>
            {row.recoverable ? `${glyph.warn} Something went wrong` : `${glyph.fail} The run stopped`}
          </Text>
          <Text>{row.message}</Text>
          {(() => {
            const hint = row.recoveryHint ?? errorRecoveryCopy(row.message);
            return hint ? <Text color={color.faint}>{hint}</Text> : null;
          })()}
        </Box>
      );
    case "compaction": {
      const finalRung = row.rungs?.at(-1);
      const tokenTrend =
        finalRung && finalRung.tokensAfter < finalRung.tokensBefore ? ` ${glyph.dot} ${finalRung.tokensBefore}→${finalRung.tokensAfter} tokens` : "";
      const level = row.level && row.level !== "verbatim" ? ` ${glyph.dot} level ${row.level}` : "";
      const budgetReset = row.rungs?.some((rung) => rung.rung === "budget-reset") === true;
      const fallback = budgetReset
        ? ` ${glyph.dot} ${compactionAnnotation({ kind: "budget-reset", form: "long" })}`
        : row.summaryFailure?.outcome === "hard-trim-fallback"
          ? ` ${glyph.dot} ${compactionAnnotation({ kind: "hard-trim-fallback", form: "long" })}`
          : "";
      const title = compactionTitle({
        ...(row.foldKind ? { foldKind: row.foldKind } : {}),
        budgetReset,
      });
      return (
        <Box marginTop={1}>
          <Text color={budgetReset || row.summaryFailure ? color.warn : color.faint}>
            {glyph.compact} {title}
            {level}
            {fallback}
            {tokenTrend} {glyph.dot} {oneLine(row.summary, 100)}
          </Text>
        </Box>
      );
    }
    case "branch_summary":
      return (
        <Box marginTop={1}>
          <Text color={color.faint}>
            {glyph.compact} {t("Branch exploration summarized")} {glyph.dot} {oneLine(row.summary, 100)}
          </Text>
        </Box>
      );
    case "browser-direct": {
      const outLines = row.output.replace(/\n+$/, "").split("\n");
      const cap = 12;
      const shown = outLines.slice(0, cap);
      const hidden = Math.max(0, outLines.length - shown.length);
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={color.faint} paddingX={1}>
          <Text bold color={color.accent}>
            {glyph.dot} /browser {row.command}
          </Text>
          {row.output.trim().length === 0 ? <Text color={color.faint}>{t("(no output)")}</Text> : shown.map((line, i) => <Text key={i}>{line}</Text>)}
          {hidden > 0 ? <Text color={color.faint}>… {hidden} more lines</Text> : null}
          {!row.ok ? <Text color={color.warn}>{t("(action failed)")}</Text> : null}
        </Box>
      );
    }
    case "user-bash": {
      const outLines = row.output.replace(/\n+$/, "").split("\n");
      const cap = 12;
      const shown = outLines.slice(0, cap);
      const hidden = Math.max(0, outLines.length - shown.length);
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={color.faint} paddingX={1}>
          <Text bold color={color.accent}>
            {glyph.dot} ! {row.command}
            {row.running ? <Text color={color.warn}> {t("(running — Esc kills)")}</Text> : null}
            {row.excluded ? <Text color={color.faint}> {t("(local only)")}</Text> : null}
          </Text>
          {row.output.trim().length === 0 ? <Text color={color.faint}>{t("(no output)")}</Text> : shown.map((line, i) => <Text key={i}>{line}</Text>)}
          {hidden > 0 ? <Text color={color.faint}>… {hidden} more lines</Text> : null}
          {row.truncated ? <Text color={color.faint}>{t("(output truncated to newest bytes)")}</Text> : null}
          {row.cancelled ? (
            <Text color={color.warn}>{t("(cancelled)")}</Text>
          ) : row.exitCode !== null && row.exitCode !== 0 ? (
            <Text color={color.warn}>exit code {row.exitCode}</Text>
          ) : null}
        </Box>
      );
    }
    case "system":
      return (
        <Box marginTop={1}>
          <Text color={color.faint}>
            {glyph.dot} {row.text}
          </Text>
        </Box>
      );
    case "system_notice":
      return <SystemNoticeItem row={row} {...(view !== undefined ? { view } : {})} />;
    case "goal":
      return <GoalNoticeItem row={row} />;
    case "team":
      return <TeamNoticeItem row={row} />;
  }
}

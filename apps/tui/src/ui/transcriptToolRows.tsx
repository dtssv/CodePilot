// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Tool, band, diff, shell, and subagent row renderers. Split from TranscriptView.tsx.
 */

import { Box, useStdout } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { tokenizeLine } from "./highlight.js";
import { Text } from "./safeText.js";
import { type SubagentRun, type ToolRow } from "./state.js";
import { padToWidth, stripAnsi, textWidth, truncateToWidth, wrapLine } from "./textWidth.js";
import { color, formatDuration, glyph, oneLine } from "./theme.js";
import { agentType, bashCommand, conclusionLines, editDiff, resultPreview, toolLabel, toolSubject } from "./toolDisplay.js";
import { elapsed, StatusDot, SYNTAX_COLOR, useTick } from "./transcriptMessageItems.js";

export function ShellCommand({ command, maxLines }: { command: string; maxLines?: number }): React.ReactElement {
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 1);
  const all = command.replace(/\n+$/, "").split("\n");
  const lines = maxLines !== undefined ? all.slice(0, maxLines) : all;
  const bg = color.surface;
  // The command panel is the one filled surface in a tool row. Every span carries the background explicitly — Ink does not inherit
  // parent backgrounds into colored children, and the right fill must be exact
  // so the band's edge lines up across rows.
  // Wrap, never truncate: a long one-liner is still the command the agent
  // actually ran, and cutting it at the terminal edge hides exactly the part
  // (paths, flags) the user needs to audit. Visual rows are capped at maxLines
  // after wrapping, so collapsed rows stay short but complete whenever possible.
  const inner = width - 2;
  const visual: { first: boolean; text: string }[] = [];
  lines.forEach((line, li) => {
    wrapLine(line.replace(/\t/g, "    "), inner).forEach((piece, pi) => {
      visual.push({ first: li === 0 && pi === 0, text: piece });
    });
  });
  const shown = maxLines !== undefined ? visual.slice(0, maxLines) : visual;
  const hiddenRows = visual.length - shown.length + (all.length - lines.length);
  return (
    <Box flexDirection="column">
      {shown.map((row, i) => {
        const fill = inner - textWidth(row.text);
        return (
          <Text key={i} wrap="truncate-end">
            <Text backgroundColor={bg} color={color.faint}>
              {row.first ? "$ " : "  "}
            </Text>
            {tokenizeLine(row.text, "bash").map((tok, j) => (
              <Text key={j} backgroundColor={bg} color={SYNTAX_COLOR[tok.kind]}>
                {tok.text}
              </Text>
            ))}
            <Text backgroundColor={bg}>{" ".repeat(Math.max(0, fill))}</Text>
          </Text>
        );
      })}
      {hiddenRows > 0 ? <Text color={color.faint}> … {hiddenRows} more lines</Text> : null}
    </Box>
  );
}

/** "⎿" gutter for a tool's result lines. */
function Result({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <Box flexDirection="row" paddingLeft={2}>
      <Text color={color.faint}>⎿ </Text>
      <Box flexDirection="column" flexGrow={1} flexShrink={1}>
        {children}
      </Box>
    </Box>
  );
}

interface BandSeg {
  text: string;
  color?: string;
}

/** A single surface-band row with independently colored segments (status marks
 * keep their color inside the unified card). Padded exactly to width. */
export function BandRow({ segs, width }: { segs: readonly BandSeg[]; width: number }): React.ReactElement {
  const bg = color.surface;
  const used = segs.reduce((n, s) => n + textWidth(s.text), 0);
  return (
    <Text wrap="truncate-end">
      {segs.map((s, i) => (
        <Text key={i} backgroundColor={bg} color={s.color}>
          {s.text}
        </Text>
      ))}
      <Text backgroundColor={bg}>{" ".repeat(Math.max(0, width - used))}</Text>
    </Text>
  );
}

/** Output lines continued on the command panel's surface: the whole tool call
 * (command + result) reads as one card instead of floating text. */
export function BandLines({ lines, tone, maxLines }: { lines: readonly string[]; tone?: string; maxLines?: number }): React.ReactElement {
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 1);
  const bg = color.surface;
  const inner = width - 2;
  const visual: string[] = [];
  lines.forEach((line) => {
    wrapLine(stripAnsi(line).replace(/\t/g, "    "), inner).forEach((piece) => {
      visual.push(piece);
    });
  });
  const shown = maxLines !== undefined ? visual.slice(0, maxLines) : visual;
  const hidden = visual.length - shown.length;
  return (
    <Box flexDirection="column">
      {shown.map((row, i) => {
        const fill = inner - textWidth(row);
        return (
          <Text key={i} wrap="truncate-end">
            <Text backgroundColor={bg}>{"  "}</Text>
            <Text backgroundColor={bg} color={tone ?? color.textMuted}>
              {row}
            </Text>
            <Text backgroundColor={bg}>{" ".repeat(Math.max(0, fill))}</Text>
          </Text>
        );
      })}
      {hidden > 0 ? <Text color={color.faint}> +{hidden} more</Text> : null}
    </Box>
  );
}

/** Diff lines as full-width +/- bands; truncated and padded per line so the
 * background edge lines up exactly at the terminal margin. */
function DiffLines({ diff }: { diff: { lines: readonly { sign: string; text: string }[]; hidden: number } }): React.ReactElement {
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 1);
  return (
    <Box flexDirection="column">
      {diff.lines.map((l, i) => {
        const bg = l.sign === "+" ? color.diffAddedBg : l.sign === "-" ? color.diffRemovedBg : undefined;
        const body = truncateToWidth(`${l.sign} ${l.text}`, width);
        return (
          <Text key={i} color={l.sign === "+" ? color.add : l.sign === "-" ? color.remove : color.faint} backgroundColor={bg} wrap="truncate-end">
            {bg ? padToWidth(body, width) : body}
          </Text>
        );
      })}
      {diff.hidden > 0 ? <Text color={color.faint}> +{diff.hidden} more</Text> : null}
    </Box>
  );
}

export function ToolHeader({
  tool,
  live = false,
  open = false,
  focused = false,
  hideCommand = false,
}: {
  tool: ToolRow;
  live?: boolean;
  /** Open state, only used for the fold marker. */
  open?: boolean;
  /** Keyboard focus, drawn as a caret so the row is discoverable. */
  focused?: boolean;
  /** The command panel carries the command instead of the header. */
  hideCommand?: boolean;
}): React.ReactElement {
  useTick(live && tool.status === "running", 1000);
  const label = toolLabel(tool);
  // Bash rows omit the duration: it added noise to the densest row type, and
  // for interrupted/resumed sessions it reflected close-time, not run-time.
  const took = tool.category === "bash" ? "" : elapsed(tool, Date.now());
  const command = tool.category === "bash" && !hideCommand ? bashCommand(tool) : undefined;
  const subject = tool.category === "bash" ? "" : toolSubject(tool);
  const kind = tool.category === "task" ? agentType(tool) : undefined;
  const multiLine = command !== undefined && (command.includes("\n") || command.length > 70);
  const collapsible = isCollapsible(tool);

  return (
    <Box flexDirection="row">
      <Text color={focused ? color.accent : color.faint}>{focused ? "▸ " : "  "}</Text>
      <StatusDot status={tool.status} live={live} />
      <Text> </Text>
      <Box flexDirection="row" flexShrink={1}>
        <Text bold>{label}</Text>
        {kind ? <Text color={color.info}> {kind}</Text> : null}
        {command !== undefined && !multiLine ? (
          <Text>
            {"  "}
            {tokenizeLine(command, "bash").map((tok, j) => (
              <Text key={j} color={SYNTAX_COLOR[tok.kind]}>
                {tok.text}
              </Text>
            ))}
          </Text>
        ) : subject ? (
          <Box flexShrink={1}>
            <Text color={tool.category === "task" ? undefined : color.faint} wrap="truncate-end">
              {"  "}
              {subject}
            </Text>
          </Box>
        ) : null}
        {tool.added ? <Text color={color.add}> +{tool.added}</Text> : null}
        {tool.removed ? <Text color={color.remove}> −{tool.removed}</Text> : null}
      </Box>
      {took ? (
        <Text color={color.faint}>
          {" "}
          {glyph.dot} {took}
        </Text>
      ) : null}
      {collapsible ? (
        <Text color={color.faint}>
          {"  "}
          {open ? "▾" : "▸"}
          {focused && !open ? " ↵" : ""}
        </Text>
      ) : null}
    </Box>
  );
}

/** A tool card: header line plus the body the viewport decided to show. */
export function ToolItem({
  tool,
  live = false,
  open = false,
  focused = false,
  runsNested = false,
}: {
  tool: ToolRow;
  live?: boolean;
  open?: boolean;
  focused?: boolean;
  runsNested?: boolean;
}): React.ReactElement {
  const command = tool.category === "bash" ? bashCommand(tool) : undefined;
  return (
    <Box flexDirection="column" marginTop={1}>
      <ToolHeader tool={tool} live={live} open={open} focused={focused} hideCommand={command !== undefined} />
      {command !== undefined ? <ShellCommand command={command} maxLines={open ? 24 : live ? 4 : 3} /> : null}
      <ToolBody tool={tool} live={live} open={open} runsNested={runsNested} />
    </Box>
  );
}

/** Tools whose body is worth folding: anything with output, a diff, or children. */
export function isCollapsible(tool: ToolRow): boolean {
  if ((tool.subagents?.length ?? 0) > 0) return true;
  if (tool.status === "running" || tool.status === "streaming") return false;
  if (tool.category === "edit" || tool.category === "write") return true;
  const lines = (tool.resultText ?? "").split("\n").length;
  return lines > 4;
}

function ToolBody({ tool, live, open, runsNested = false }: { tool: ToolRow; live: boolean; open: boolean; runsNested?: boolean }): React.ReactElement | null {
  if (tool.category === "task" || (tool.subagents?.length ?? 0) > 0) {
    // Nested rows already print every run below this header; repeating them here
    // is what made one delegation read as three identical objectives.
    return runsNested ? null : <SubagentBody tool={tool} live={live} open={open} />;
  }
  if (tool.status === "streaming") {
    // Pre-seal generation: the input is still arriving and nothing has run.
    // Show the growing content instead of a silent spinner — the structured
    // preview (path landed in the header target) plus the tail of the
    // largest string member, so a minutes-long write is visible progress.
    const stream = tool.inputStream;
    if (!stream) return null;
    const size = stream.content ? `${stream.content.chars.toLocaleString()} chars · ${stream.content.lines} lines` : `${stream.bytes.toLocaleString()} chars`;
    const tailLines = stream.content?.tail.split("\n").filter((l) => l.length > 0) ?? [];
    return (
      <Result>
        <Text color={color.faint}>writing — {size} so far</Text>
        {tailLines.map((line, i) => (
          <Text key={i} color={color.textMuted} wrap="truncate-end">
            {line}
          </Text>
        ))}
      </Result>
    );
  }
  if (tool.status === "running") {
    if (!live) return null;
    // Foreground bash streams a bounded output tail via bash_output events —
    // show the newest lines as they land instead of a silent spinner (the
    // live-output pattern). The preview replaces wholesale each emission, so
    // rendering the tail slice is the whole state.
    const preview = tool.category === "bash" ? tool.liveOutput : undefined;
    if (preview && preview.tail.trim().length > 0) {
      const lines = preview.tail.replace(/\n+$/, "").split("\n");
      const shown = lines.slice(-8);
      return (
        <Result>
          {preview.truncated ? <Text color={color.faint}>{t("(output truncated — showing end)")}</Text> : null}
          {lines.length > shown.length ? <Text color={color.faint}>…</Text> : null}
          {shown.map((line, i) => (
            <Text key={i} color={color.faint} wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Result>
      );
    }
    return (
      <Result>
        <Text color={color.faint}>running…</Text>
      </Result>
    );
  }
  if ((tool.category === "edit" || tool.category === "write") && tool.status === "ok") {
    const diff = editDiff(tool, open ? 200 : 3);
    if (diff.lines.length === 0) return null;
    return <DiffLines diff={diff} />;
  }
  const preview = resultPreview(tool, open ? 200 : 4);
  if (preview.lines.length === 0) return null;
  const tone = preview.tone === "error" ? color.remove : preview.tone === "faint" ? color.faint : undefined;
  const lines = preview.hidden > 0 ? [...preview.lines, `+${preview.hidden} more`] : preview.lines;
  return <BandLines lines={lines.map((l) => l || " ")} tone={tone} />;
}

function stepLine(step: ToolRow): string {
  const subject = toolSubject(step);
  return `${toolLabel(step)}${subject ? `  ${oneLine(subject, 90)}` : ""}`;
}

function SubagentBody({ tool, live, open }: { tool: ToolRow; live: boolean; open: boolean }): React.ReactElement | null {
  const runs = tool.subagents ?? [];
  if (runs.length === 0) {
    if (tool.status === "running") {
      return live ? (
        <Result>
          <Text color={color.faint}>{t("starting sub-agent…")}</Text>
        </Result>
      ) : null;
    }
    const preview = resultPreview({ ...tool, category: "other" }, 3);
    // No run details (e.g. a backfilled session): the report body is still
    // readable, but its JSON findings must not print as raw braces.
    const fallback = tool.name === "task" || tool.name === "team" ? conclusionLines(tool.resultText, 12).slice(0, 3) : preview.lines;
    return fallback.length > 0 ? (
      <Result>
        {fallback.map((l, i) => (
          <Text key={i} color={tool.status === "error" ? color.remove : color.faint} wrap="truncate-end">
            {l}
          </Text>
        ))}
      </Result>
    ) : null;
  }
  return (
    <Result>
      {runs.map((run) => (
        <SubagentRunView key={run.index} run={run} multi={runs.length > 1} live={live} open={open} />
      ))}
    </Result>
  );
}

export function SubagentRunView({
  run,
  multi,
  live,
  open,
  focused = false,
  drillable = false,
}: {
  run: SubagentRun;
  multi: boolean;
  live: boolean;
  open: boolean;
  focused?: boolean;
  /** Adds the ↵ affordance; the parent owns what ↵ does. */
  drillable?: boolean;
}): React.ReactElement {
  // Open cards keep the whole step list; collapsed ones stay a glance (progress
  // plus the tail) so a long sub-agent run cannot swallow the viewport.
  const keep = open ? run.steps.length : live ? 4 : 3;
  const hidden = Math.max(0, run.steps.length - keep);
  const shown = run.steps.slice(hidden);
  const { stdout } = useStdout();
  // Nested runs render inside the ⎿ result gutter (6 cells), so the band must
  // stop short of the terminal edge — full width wraps and leaves fragments.
  const bandWidth = Math.max(20, (stdout.columns || 80) - 7);
  const ms = run.startedAt ? (run.finishedAt ?? Date.now()) - run.startedAt : 0;
  const stateColor = run.state === "running" ? color.accent : run.state === "ok" ? color.add : color.remove;
  const stateWord = run.state === "running" ? "working" : run.state === "ok" ? "done" : run.state;
  // Flattened rather than raw: a sub-agent that answers with JSON would
  // otherwise print braces and quoted keys into the transcript.
  const previewLines = conclusionLines(run.text, 12)
    .map((l) => l.replace(/\*\*|__|`/g, "").replace(/^#+\s*/, ""))
    .filter((l) => l.trim())
    .slice(0, run.state === "running" ? 1 : open ? 12 : 6);
  if (!open && !live) {
    // Settled + collapsed: one quiet line. The drill view owns the detail —
    // printing steps here duplicated what the drilldown shows far better.
    const excerpt = previewLines[0] ? ` — ${previewLines[0]}` : "";
    return (
      <Box flexDirection="row">
        <Text color={stateColor}>{focused ? "▸ " : "◇ "}</Text>
        {multi ? (
          <Text bold color={color.info}>
            #{run.runSeq ?? run.index + 1}{" "}
          </Text>
        ) : null}
        <Box flexGrow={1} flexShrink={1} marginRight={1}>
          <Text wrap="truncate-end" color={color.textMuted}>
            {oneLine(run.objective.replace(/\s+/g, " ").trim(), 60)}
            {excerpt ? <Text color={color.faint}>{excerpt}</Text> : null}
          </Text>
        </Box>
        <Text color={color.faint}>
          <Text color={stateColor}>{stateWord}</Text> {run.steps.length} steps
          {ms >= 100 ? ` ${glyph.dot} ${formatDuration(ms)}` : ""}
        </Text>
      </Box>
    );
  }
  return (
    <Box flexDirection="column">
      {/* Header: the objective is the content, so it gets the normal foreground
          and the whole width; state and cost move to a right-aligned tail. */}
      <Box flexDirection="row">
        <Text color={focused ? color.accent : stateColor}>{focused ? "▸ " : "◇ "}</Text>
        {multi ? (
          <Text bold color={color.info}>
            #{run.runSeq ?? run.index + 1}{" "}
          </Text>
        ) : null}
        <Box flexGrow={1} flexShrink={1} marginRight={1}>
          <Text bold={focused} wrap="truncate-end">
            {run.objective.replace(/\s+/g, " ").trim()}
          </Text>
        </Box>
        <Text color={color.faint}>
          <Text color={stateColor}>{stateWord}</Text> {run.steps.length} {run.steps.length === 1 ? "step" : "steps"}
          {ms >= 100 ? ` ${glyph.dot} ${formatDuration(ms)}` : ""}
          {run.background ? ` ${glyph.dot} bg` : ""}
          {drillable ? (focused ? ` ${glyph.dot} ↵ open` : ` ${glyph.dot} ↵`) : ""}
        </Text>
      </Box>
      {/* A hairline gutter ties the steps to the run without another indent
          level, and keeps sibling runs visibly separate. */}
      <Box flexDirection="column">
        {hidden > 0 ? <Text color={color.faint}> … {hidden} earlier steps</Text> : null}
        {shown.map((s) => {
          const open = s.status === "running" && run.state === "running";
          const mark = open ? "◌" : s.status === "error" ? glyph.fail : s.status === "running" ? glyph.dot : glyph.ok;
          const tint = open ? color.accent : s.status === "error" ? color.remove : s.status === "running" ? color.faint : color.add;
          const line = truncateToWidth(stepLine(s), bandWidth - 4);
          return (
            <BandRow
              key={s.id}
              width={bandWidth}
              segs={[
                { text: `  ${mark} `, color: tint },
                { text: line, color: open ? undefined : color.textMuted },
              ]}
            />
          );
        })}
        {previewLines.map((l, i) => (
          <BandRow
            key={`p${i}`}
            width={bandWidth}
            segs={[
              {
                text: `  ${truncateToWidth(l, bandWidth - 2)}`,
                color: run.state === "running" ? color.faint : undefined,
              },
            ]}
          />
        ))}
      </Box>
    </Box>
  );
}

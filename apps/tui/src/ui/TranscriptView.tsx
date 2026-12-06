/**
 * Transcript rendering. Each row renders on its own: finished rows are printed
 * once into terminal scrollback through Ink's `<Static>`, and only rows still
 * changing (streaming text, running tools, active sub-agents) live in the
 * redrawn region at the bottom. The same components serve both; `live` only
 * switches on animation and the compact "tail" views.
 */
import React from "react";
import { Box, useStdout } from "ink";
import { Text } from "./safeText.js";
import { hasVisibleAssistantContent, type PlanStep } from "@codepilot/core";
import { Markdown } from "./Markdown.js";
import type { MessageRow, Row, SubagentRun, ToolRow } from "./state.js";
import { brand, color, formatDuration, glyph, oneLine, shortPath } from "./theme.js";
import { tokenizeLine, type TokenKind } from "./highlight.js";
import { syntax } from "./theme.js";
import { planProgress } from "./transcript.js";
import { agentType, bashCommand, conclusionLines, editDiff, resultPreview, toolLabel, toolSubject } from "./toolDisplay.js";
import { padToWidth, stripAnsi, textWidth, truncateToWidth, wrapLine } from "./textWidth.js";

const SYNTAX_COLOR: Record<TokenKind, string | undefined> = {
  plain: undefined,
  comment: syntax.comment,
  string: syntax.string,
  number: syntax.number,
  keyword: syntax.keyword,
};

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
      return (
        <AssistantItem
          msg={row.msg}
          maxLines={live ? maxLines : undefined}
          open={view?.open}
          focused={view?.focused}
        />
      );
    case "tool":
      return row.tool.category === "plan" ? null : (
        <ToolItem
          tool={row.tool}
          live={live}
          open={view?.open}
          focused={view?.focused}
          runsNested={view?.runsNested}
        />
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
  width,
}: {
  version: string;
  model?: string;
  providerId?: string;
  cwd: string;
  agentMode: string;
  permissionMode: string;
  connection?: string;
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
        <Text color={color.faint}>  v{version}</Text>
        <Box flexGrow={1} />
        <Text color={color.accent}>{mode}</Text>
        <Text color={color.faint}> {glyph.dot} {permissionMode}</Text>
        {connection ? <Text color={color.faint}> {glyph.dot} {connection}</Text> : null}
      </Box>
      <Text>
        {label("model")}
        {providerId ? <Text color={color.faint}>{providerId} {glyph.dot} </Text> : null}
        <Text>{model ?? "not configured — run /connect"}</Text>
      </Text>
      <Text>
        {label("folder")}
        <Text>{shortPath(cwd)}</Text>
      </Text>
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

/* ---------------- user / assistant ---------------- */

function UserItem({ text, steer }: { text: string; steer?: boolean }): React.ReactElement {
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

/** Last `n` lines of streaming markdown, reopening a code fence cut in half. */
export function tailMarkdown(text: string, n: number): { text: string; hidden: number } {
  const lines = text.split("\n");
  if (lines.length <= n) return { text, hidden: 0 };
  const cut = lines.length - n;
  const head = lines.slice(0, cut);
  const fences = head.filter((l) => /^\s*(```|~~~)/.test(l)).length;
  const tail = lines.slice(cut);
  return { text: (fences % 2 === 1 ? "```\n" : "") + tail.join("\n"), hidden: cut };
}

function AssistantItem({
  msg,
  maxLines,
  open,
  focused,
}: {
  msg: MessageRow;
  maxLines?: number;
  open?: boolean;
  focused?: boolean;
}): React.ReactElement {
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
              <Markdown dimColor={false} final={!streaming}>{body.text}</Markdown>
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

function ThinkingItem({
  text,
  live,
  open = false,
  focused = false,
}: {
  text: string;
  live: boolean;
  open?: boolean;
  focused?: boolean;
}): React.ReactElement {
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

function useTick(active: boolean, ms: number): number {
  const [n, setN] = React.useState(0);
  React.useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setN((i) => i + 1), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return n;
}

function StatusDot({ status, live }: { status: ToolRow["status"]; live: boolean }): React.ReactElement {
  const tick = useTick(live && status === "running", 500);
  if (status === "running") return <Text color={color.accent}>{BLINK[tick % 2]}</Text>;
  // ✓/✗ read at a glance in a dense transcript where three dot shapes do not.
  if (status === "error") return <Text color={color.remove}>{glyph.fail}</Text>;
  return <Text color={color.add}>{glyph.ok}</Text>;
}

function elapsed(tool: Pick<ToolRow, "startedAt" | "finishedAt" | "status">, now: number): string {
  if (!tool.startedAt) return "";
  const end = tool.finishedAt ?? (tool.status === "running" ? now : undefined);
  if (end === undefined) return "";
  const ms = end - tool.startedAt;
  return ms >= 100 ? formatDuration(ms) : "";
}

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
      {hiddenRows > 0 ? <Text color={color.faint}>  … {hiddenRows} more lines</Text> : null}
    </Box>
  );
}

/** "⎿" gutter for a tool's result lines. */
function Result({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <Box flexDirection="row" paddingLeft={2}>
      <Text color={color.faint}>⎿  </Text>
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
export function BandLines({
  lines,
  tone,
  maxLines,
}: {
  lines: readonly string[];
  tone?: string;
  maxLines?: number;
}): React.ReactElement {
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 1);
  const bg = color.surface;
  const inner = width - 2;
  const visual: string[] = [];
  lines.forEach((line) => {
    wrapLine(stripAnsi(line).replace(/\t/g, "    "), inner).forEach((piece) => visual.push(piece));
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
      {hidden > 0 ? <Text color={color.faint}>  +{hidden} more</Text> : null}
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
          <Text
            key={i}
            color={l.sign === "+" ? color.add : l.sign === "-" ? color.remove : color.faint}
            backgroundColor={bg}
            wrap="truncate-end"
          >
            {bg ? padToWidth(body, width) : body}
          </Text>
        );
      })}
      {diff.hidden > 0 ? <Text color={color.faint}>  +{diff.hidden} more</Text> : null}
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
        {tool.added ? <Text color={color.add}>  +{tool.added}</Text> : null}
        {tool.removed ? <Text color={color.remove}> −{tool.removed}</Text> : null}
      </Box>
      {took ? <Text color={color.faint}> {glyph.dot} {took}</Text> : null}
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

/** Tools whose body is worth folding: anything with output, a diff, or children. */
function isCollapsible(tool: ToolRow): boolean {
  if ((tool.subagents?.length ?? 0) > 0) return true;
  if (tool.status === "running") return false;
  if (tool.category === "edit" || tool.category === "write") return true;
  const lines = (tool.resultText ?? "").split("\n").length;
  return lines > 4;
}

function ToolBody({
  tool,
  live,
  open,
  runsNested = false,
}: {
  tool: ToolRow;
  live: boolean;
  open: boolean;
  runsNested?: boolean;
}): React.ReactElement | null {
  if (tool.category === "task" || (tool.subagents?.length ?? 0) > 0) {
    // Nested rows already print every run below this header; repeating them here
    // is what made one delegation read as three identical objectives.
    return runsNested ? null : <SubagentBody tool={tool} live={live} open={open} />;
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
          {preview.truncated ? (
            <Text color={color.faint}>(output truncated — showing end)</Text>
          ) : null}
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
    return (
      <DiffLines diff={diff} />
    );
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

function SubagentBody({
  tool,
  live,
  open,
}: {
  tool: ToolRow;
  live: boolean;
  open: boolean;
}): React.ReactElement | null {
  const runs = tool.subagents ?? [];
  if (runs.length === 0) {
    if (tool.status === "running") {
      return live ? (
        <Result>
          <Text color={color.faint}>starting sub-agent…</Text>
        </Result>
      ) : null;
    }
    const preview = resultPreview({ ...tool, category: "other" }, 3);
    // No run details (e.g. a backfilled session): the report body is still
    // readable, but its JSON findings must not print as raw braces.
    const fallback =
      tool.name === "task" || tool.name === "team" ? conclusionLines(tool.resultText, 12).slice(0, 3) : preview.lines;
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
        {multi ? <Text bold color={color.info}>#{(run.runSeq ?? run.index + 1)} </Text> : null}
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
        {multi ? <Text bold color={color.info}>#{(run.runSeq ?? run.index + 1)} </Text> : null}
        <Box flexGrow={1} flexShrink={1} marginRight={1}>
          <Text bold={focused} wrap="truncate-end">
            {run.objective.replace(/\s+/g, " ").trim()}
          </Text>
        </Box>
        <Text color={color.faint}>
          <Text color={stateColor}>{stateWord}</Text>
          {" "}
          {run.steps.length} {run.steps.length === 1 ? "step" : "steps"}
          {ms >= 100 ? ` ${glyph.dot} ${formatDuration(ms)}` : ""}
          {run.background ? ` ${glyph.dot} bg` : ""}
          {drillable ? (focused ? ` ${glyph.dot} ↵ open` : ` ${glyph.dot} ↵`) : ""}
        </Text>
      </Box>
      {/* A hairline gutter ties the steps to the run without another indent
          level, and keeps sibling runs visibly separate. */}
      <Box flexDirection="column">
        {hidden > 0 ? <Text color={color.faint}>  … {hidden} earlier steps</Text> : null}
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
            segs={[{ text: `  ${truncateToWidth(l, bandWidth - 2)}`, color: run.state === "running" ? color.faint : undefined }]}
          />
        ))}
      </Box>
    </Box>
  );
}

/* ---------------- plan & notices ---------------- */

function PlanItem({
  steps,
  open = true,
  focused = false,
}: {
  steps: PlanStep[];
  open?: boolean;
  focused?: boolean;
}): React.ReactElement {
  const { done, total } = planProgress(steps);
  const shown = open ? steps : steps.filter((s) => s.status !== "completed");
  const folded = steps.length - shown.length;
  return (
    <Box marginTop={1} flexDirection="column">
      <Text>
        <Text color={focused ? color.accent : color.info}>{focused ? "▸ " : "▤ "}</Text>
        <Text bold>Plan</Text>
        <Text color={color.faint}>  {done}/{total} done</Text>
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

function NoticeItem({ row, view }: { row: Exclude<Row, { kind: "user" | "assistant" | "tool" | "plan" | "usage" }>; view?: RowView }): React.ReactElement | null {
  switch (row.kind) {
    case "attempt": {
      const a = row.attempt;
      const bits = [
        `attempt ${a.attemptIndex + 1} ${a.outcome}`,
        a.failureKind,
        a.finishReason ? `finish=${a.finishReason}` : undefined,
        a.sealedToolCalls !== undefined ? `${a.sealedToolCalls} tool${a.sealedToolCalls === 1 ? "" : "s"} kept` : undefined,
        a.shrinkStep ? `${a.shrinkStep} shrink` : undefined,
      ].filter((x): x is string => x !== undefined);
      return (
        <Box marginTop={1}>
          <Text color={color.faint}>{glyph.dot} provider {bits.join(` ${glyph.dot} `)}</Text>
        </Box>
      );
    }
    case "retry": {
      const wait = row.delayMs > 0 ? ` in ${formatDuration(row.delayMs)}` : "";
      return (
        <Box marginTop={1}>
          <Text color={color.warn}>
            {glyph.retry} Retrying ({row.attempt}/{row.maxAttempts}){wait}
          </Text>
          {row.reason.trim() ? <Text color={color.faint}> {glyph.dot} {oneLine(row.reason, 100)}</Text> : null}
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
          <Text color={color.faint}>/retry sends the last prompt again.</Text>
        </Box>
      );
    case "compaction":
      return (
        <Box marginTop={1}>
          <Text color={color.faint}>
            {glyph.compact} Context compacted {glyph.dot} {oneLine(row.summary, 100)}
          </Text>
        </Box>
      );
    case "branch_summary":
      return (
        <Box marginTop={1}>
          <Text color={color.faint}>
            {glyph.compact} Branch exploration summarized {glyph.dot} {oneLine(row.summary, 100)}
          </Text>
        </Box>
      );
    case "user-bash": {
      const outLines = row.output.replace(/\n+$/, "").split("\n");
      const cap = 12;
      const shown = outLines.slice(0, cap);
      const hidden = Math.max(0, outLines.length - shown.length);
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={color.faint} paddingX={1}>
          <Text bold color={color.accent}>
            {glyph.dot} ! {row.command}
            {row.running ? <Text color={color.warn}>  (running — Esc kills)</Text> : null}
            {row.excluded ? <Text color={color.faint}>  (local only)</Text> : null}
          </Text>
          {row.output.trim().length === 0 ? (
            <Text color={color.faint}>(no output)</Text>
          ) : (
            shown.map((line, i) => <Text key={i}>{line}</Text>)
          )}
          {hidden > 0 ? <Text color={color.faint}>… {hidden} more lines</Text> : null}
          {row.truncated ? <Text color={color.faint}>(output truncated to newest bytes)</Text> : null}
          {row.cancelled ? (
            <Text color={color.warn}>(cancelled)</Text>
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
    case "system_notice": {
      const lines = row.text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
      const expanded = view?.open === true;
      const cap = expanded ? 24 : 4;
      const preview = lines.slice(0, cap);
      const hidden = Math.max(0, lines.length - preview.length);
      const label = row.noticeKind === "background_subagent_completion"
        ? "Background sub-agent"
        : "System notice";
      return (
        <Box marginTop={1} flexDirection="column" borderStyle="round" borderColor={color.accent} paddingX={1}>
          <Text color={color.accent} bold>{glyph.dot} {label}</Text>
          {preview.map((line, i) => (
            <Text key={i} color={i === 0 ? undefined : color.faint}>{oneLine(line, 160)}</Text>
          ))}
          {hidden > 0 ? <Text color={color.faint}>… {hidden} more line{hidden === 1 ? "" : "s"}{expanded ? " (capped)" : ""}</Text> : null}
        </Box>
      );
    }
    case "goal": {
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
          {row.detail ? <Text color={color.faint}>  {oneLine(row.detail, 120)}</Text> : null}
        </Box>
      );
    }
    case "team": {
      const tint =
        row.msgKind === "assignment" ? color.info
        : row.msgKind === "conclusion" ? color.add
        : row.msgKind === "conflict" ? color.warn
        : row.msgKind === "summary" ? color.accent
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
  }
}

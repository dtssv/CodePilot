// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Ctrl+O detail viewer: every tool call of the session in a list, and for the
 * selected one its full command/input, full output and — for sub-agent calls —
 * each sub-agent's steps, results and conclusion. Every line is pre-wrapped to
 * the terminal width so the overlay's height is exact and always shorter than
 * the terminal (Ink reprints the whole screen otherwise).
 */

import { Box, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { editInExternalEditor } from "./externalEditor.js";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import type { Row, SubagentRun, ToolRow } from "./state.js";
import { truncateToWidth, wrapLine } from "./textWidth.js";
import { color, formatDuration, glyph } from "./theme.js";
import { agentType, bashCommand, conclusionLines, displayLines, harnessResultPreview, toolLabel, toolSubject } from "./toolDisplay.js";

export interface ViewLine {
  text: string;
  color?: string;
  bold?: boolean;
}

/** Tool calls in transcript order (plan bookkeeping excluded). */
export function viewerTools(rows: readonly Row[]): ToolRow[] {
  const out: ToolRow[] = [];
  for (const r of rows) if (r.kind === "tool" && r.tool.category !== "plan") out.push(r.tool);
  return out;
}

function duration(t: { startedAt?: number; finishedAt?: number }): string {
  return t.startedAt && t.finishedAt ? formatDuration(t.finishedAt - t.startedAt) : "";
}

function statusWord(s: ToolRow["status"]): ViewLine {
  return s === "running"
    ? { text: "running", color: color.accent }
    : s === "error"
      ? { text: "failed", color: color.remove }
      : { text: "succeeded", color: color.add };
}

function pretty(input: unknown): string[] {
  if (input === undefined) return [];
  try {
    return JSON.stringify(input, null, 2).split("\n");
  } catch {
    return [String(input)];
  }
}

function pushWrapped(out: ViewLine[], text: string, width: number, style: Omit<ViewLine, "text"> = {}, indent = ""): void {
  for (const logical of text.split("\n")) {
    for (const piece of wrapLine(logical, width - indent.length)) out.push({ text: indent + piece, ...style });
  }
}

function runLines(out: ViewLine[], run: SubagentRun, width: number): void {
  const seq = run.runSeq ?? run.index + 1;
  const state = run.state === "running" ? color.accent : run.state === "ok" ? color.add : color.remove;
  out.push({ text: "" });
  out.push({
    text: `◇ Sub-agent #${seq} · ${run.state}${run.background ? " · background" : ""}`,
    color: state,
    bold: true,
  });
  pushWrapped(out, run.objective, width, { color: color.faint }, "  ");
  if (run.sessionId) out.push({ text: `  session ${run.sessionId}`, color: color.faint });
  for (const step of run.steps) {
    const mark = step.status === "running" ? "◌" : step.status === "error" ? glyph.fail : glyph.ok;
    const tone = step.status === "error" ? color.remove : step.status === "running" ? color.accent : color.add;
    const subject = toolSubject(step);
    const took = duration(step);
    out.push({ text: "" });
    pushWrapped(out, `${mark} ${toolLabel(step)}${subject ? `  ${subject}` : ""}${took ? `  (${took})` : ""}`, width, { color: tone }, "  ");
    const res = displayLines(step);
    for (const l of res.slice(0, 30)) pushWrapped(out, l, width, { color: step.status === "error" ? color.remove : undefined }, "    ");
    if (res.length > 30)
      out.push({
        text: `    … ${res.length - 30} more lines`,
        color: color.faint,
      });
  }
  if (run.text) {
    out.push({ text: "" });
    out.push({ text: "  Conclusion", bold: true });
    // Flattened so a JSON conclusion reads as `key: value`, not raw braces.
    for (const l of conclusionLines(run.text, 60)) pushWrapped(out, l, width, {}, "  ");
  }
}

/** Full detail of one tool call as pre-wrapped lines. */
export function detailLines(tool: ToolRow, width: number): ViewLine[] {
  const out: ViewLine[] = [];
  const kind = agentType(tool);
  const took = duration(tool);
  const st = statusWord(tool.status);
  out.push({
    text: `${toolLabel(tool)}${kind ? ` · ${kind}` : ""}`,
    bold: true,
  });
  out.push({
    text: `${st.text}${took ? ` in ${took}` : ""} · ${tool.name} · ${tool.id}`,
    color: st.color,
  });
  out.push({ text: "" });

  const command = tool.category === "bash" ? bashCommand(tool) : undefined;
  if (command !== undefined) {
    out.push({ text: "Command", bold: true });
    command
      .replace(/\n+$/, "")
      .split("\n")
      .forEach((l, i) => {
        pushWrapped(out, `${i === 0 ? "$ " : "  "}${l}`, width, { color: color.info }, "  ");
      });
    const rest = { ...(tool.input as Record<string, unknown>) };
    delete rest.command;
    delete rest.cmd;
    if (Object.keys(rest).length > 0) for (const l of pretty(rest)) pushWrapped(out, l, width, { color: color.faint }, "  ");
  } else if (tool.category === "task") {
    out.push({ text: "Objective", bold: true });
    pushWrapped(out, toolSubject(tool), width, {}, "  ");
  } else {
    out.push({ text: "Input", bold: true });
    for (const l of pretty(tool.input)) pushWrapped(out, l, width, { color: color.faint }, "  ");
  }

  for (const run of tool.subagents ?? []) runLines(out, run, width);

  out.push({ text: "" });
  out.push({
    text: tool.category === "task" ? t("Result returned to the agent") : t("Output"),
    bold: true,
  });
  if (tool.status === "running") out.push({ text: "  (still running)", color: color.faint });
  else {
    const harness = harnessResultPreview(tool.resultText);
    if (harness) {
      pushWrapped(
        out,
        harness.line,
        width,
        {
          color: harness.tone === "error" ? color.remove : color.faint,
        },
        "  ",
      );
    } else {
      // A fan-out report interleaves headings with each sub-agent's findings,
      // which are often a JSON block — flatten it rather than print braces.
      const res = tool.name === "task" || tool.name === "team" ? conclusionLines(tool.resultText, 60) : displayLines(tool);
      if (res.length === 0) out.push({ text: "  (no output)", color: color.faint });
      for (const l of res) pushWrapped(out, l, width, { color: tool.status === "error" ? color.remove : undefined }, "  ");
    }
  }
  if (tool.artifactRef) {
    out.push({ text: "" });
    out.push({
      text: `Full output stored as artifact ${tool.artifactRef}`,
      color: color.faint,
    });
  }
  return out;
}

function listLine(tool: ToolRow, width: number): string {
  const mark = tool.status === "running" ? "◌" : tool.status === "error" ? glyph.fail : glyph.ok;
  const runs = tool.subagents?.length ?? 0;
  const steps = (tool.subagents ?? []).reduce((n, r) => n + r.steps.length, 0);
  const extra = runs > 0 ? `  [${runs > 1 ? `${runs} agents, ` : ""}${steps} steps]` : "";
  const took = duration(tool);
  const subject = toolSubject(tool).replace(/\s+/g, " ");
  return truncateToWidth(`${mark} ${toolLabel(tool).padEnd(10)} ${subject}${extra}${took ? `  ${took}` : ""}`, width);
}

/** Row indices whose label+subject match the query (case-insensitive). */
export function matchRows(tools: readonly ToolRow[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const out: number[] = [];
  tools.forEach((t, i) => {
    const hay = `${toolLabel(t)} ${toolSubject(t)} ${t.name}`.toLowerCase();
    if (hay.includes(q)) out.push(i);
  });
  return out;
}

/** Line indices containing the query (case-insensitive). */
export function matchLines(lines: readonly ViewLine[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const out: number[] = [];
  lines.forEach((l, i) => {
    if (l.text.toLowerCase().includes(q)) out.push(i);
  });
  return out;
}

/** The match position after `cur` moving in `dir` (+1/-1), wrapping. */
export function nextMatch(matches: readonly number[], cur: number, dir: 1 | -1): number | undefined {
  if (matches.length === 0) return undefined;
  if (dir === 1) return matches.find((m) => m > cur) ?? matches[0];
  for (let i = matches.length - 1; i >= 0; i--) if (matches[i]! < cur) return matches[i];
  return matches[matches.length - 1];
}

export function ToolViewer({
  rows,
  width,
  height,
  onClose,
}: {
  rows: readonly Row[];
  width: number;
  /** Total rows the overlay may use, including its header and footer. */
  height: number;
  onClose: () => void;
}): React.ReactElement {
  const tools = viewerTools(rows);
  const [selected, setSelected] = React.useState(Math.max(0, tools.length - 1));
  const [openId, setOpenId] = React.useState<string | null>(null);
  const [scroll, setScroll] = React.useState(0);
  // `/` search: typing edits the query; Enter keeps it, Esc clears. With a
  // query in force n/N jump between matches — list rows in list mode, matched
  // output lines in detail mode.
  const [query, setQuery] = React.useState("");
  const [searching, setSearching] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const inner = Math.max(20, width - 2);
  const body = Math.max(3, height - 3);

  const open = openId ? tools.find((t) => t.id === openId) : undefined;
  const lines = open ? detailLines(open, inner) : [];
  const maxScroll = Math.max(0, lines.length - body);
  const rowMatches = React.useMemo(() => matchRows(tools, query), [tools, query]);
  const lineMatches = React.useMemo(() => matchLines(lines, query), [lines, query]);

  // `v` — write the detail text to a temp file and hand the terminal to
  // $EDITOR export. Edits are discarded; this is for reading in a
  // real editor with search, not for editing the transcript.
  const exportToEditor = (): void => {
    const text = open
      ? detailLines(open, 100)
          .map((l) => l.text)
          .join("\n")
      : tools
          .map((t) =>
            detailLines(t, 100)
              .map((l) => l.text)
              .join("\n"),
          )
          .join(`\n\n${"─".repeat(40)}\n\n`);
    const raw = process.stdin.isTTY ? process.stdin.isRaw : false;
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    const r = editInExternalEditor(text);
    if (process.stdin.isTTY) process.stdin.setRawMode(raw);
    setNotice(r.ok ? null : `export: ${r.error}`);
  };

  useInput((ch, key) => {
    if (searching) {
      if (key.return) setSearching(false);
      else if (isEscape(ch, key)) {
        setSearching(false);
        setQuery("");
      } else if (key.backspace || key.delete) setQuery((s) => s.slice(0, -1));
      else if (ch && !key.ctrl && !key.meta) setQuery((s) => s + ch);
      return;
    }
    if (ch === "/") {
      setSearching(true);
      return;
    }
    if (open) {
      const page = Math.max(1, body - 1);
      if (isEscape(ch, key) && query) setQuery("");
      else if (isEscape(ch, key) || key.leftArrow || ch === "q") {
        setOpenId(null);
        setScroll(0);
      } else if (key.ctrl && ch === "o") onClose();
      else if (key.upArrow || ch === "k") setScroll((s) => Math.max(0, s - 1));
      else if (key.downArrow || ch === "j") setScroll((s) => Math.min(maxScroll, s + 1));
      else if (key.pageUp || ch === "b") setScroll((s) => Math.max(0, s - page));
      else if (key.pageDown || ch === " ") setScroll((s) => Math.min(maxScroll, s + page));
      else if (ch === "g") setScroll(0);
      else if (ch === "G") setScroll(maxScroll);
      else if (ch === "v") exportToEditor();
      else if (ch === "n" && query) {
        const m = nextMatch(lineMatches, scroll, 1);
        if (m !== undefined) setScroll(Math.min(m, maxScroll));
      } else if (ch === "N" && query) {
        const m = nextMatch(lineMatches, scroll, -1);
        if (m !== undefined) setScroll(Math.min(m, maxScroll));
      }
      return;
    }
    if (isEscape(ch, key) && query) setQuery("");
    else if (isEscape(ch, key) || ch === "q" || (key.ctrl && ch === "o")) onClose();
    else if (key.upArrow || ch === "k") setSelected((i) => Math.max(0, i - 1));
    else if (key.downArrow || ch === "j") setSelected((i) => Math.min(tools.length - 1, i + 1));
    else if (key.pageUp) setSelected((i) => Math.max(0, i - body));
    else if (key.pageDown) setSelected((i) => Math.min(tools.length - 1, i + body));
    else if (ch === "g") setSelected(0);
    else if (ch === "G") setSelected(tools.length - 1);
    else if (ch === "v") exportToEditor();
    else if (ch === "n" && query) {
      const m = nextMatch(rowMatches, selected, 1);
      if (m !== undefined) setSelected(m);
    } else if (ch === "N" && query) {
      const m = nextMatch(rowMatches, selected, -1);
      if (m !== undefined) setSelected(m);
    } else if ((key.return || key.rightArrow) && tools[selected]) {
      setOpenId(tools[selected]!.id);
      setScroll(0);
    }
  });

  if (open) {
    const top = Math.min(scroll, maxScroll);
    const view = lines.slice(top, top + body);
    const pct = lines.length <= body ? "all" : `${Math.round(((top + view.length) / lines.length) * 100)}%`;
    return (
      <Box flexDirection="column" height={height}>
        <Text color={color.accent} bold wrap="truncate-end">
          {truncateToWidth(`${glyph.logo} Tool details · ${toolLabel(open)} ${toolSubject(open).replace(/\s+/g, " ")}`, inner)}
        </Text>
        <Box flexDirection="column" height={body} paddingLeft={1}>
          {view.map((l, i) => (
            <Text key={top + i} color={l.color} bold={l.bold} wrap="truncate-end">
              {l.text || " "}
            </Text>
          ))}
        </Box>
        <Text color={color.edge}>{"─".repeat(Math.min(inner, 120))}</Text>
        <Text color={color.faint} wrap="truncate-end">
          {searching
            ? `/ ${query}▌`
            : query
              ? `/ ${query} · ${lineMatches.length} match${lineMatches.length === 1 ? "" : "es"} · n/N jump`
              : (notice ??
                `↑↓/jk scroll ${glyph.dot} g/G top/bottom ${glyph.dot} / search ${glyph.dot} v export ${glyph.dot} esc back ${glyph.dot} ^O close ${glyph.dot} ${pct}`)}
        </Text>
      </Box>
    );
  }

  const first = Math.max(0, Math.min(selected - Math.floor(body / 2), tools.length - body));
  const visible = tools.slice(first, first + body);
  return (
    <Box flexDirection="column" height={height}>
      <Text color={color.accent} bold>
        {glyph.logo} {t("Tool calls ·")} {tools.length}
      </Text>
      <Box flexDirection="column" height={body} paddingLeft={1}>
        {tools.length === 0 ? <Text color={color.faint}>{t("No tool calls in this session yet.")}</Text> : null}
        {visible.map((t, i) => {
          const idx = first + i;
          const sel = idx === selected;
          return (
            <Text
              key={t.id}
              color={sel ? color.accent : t.status === "error" ? color.remove : undefined}
              backgroundColor={sel ? color.selection : undefined}
              bold={sel}
              dimColor={!sel && query !== "" && !rowMatches.includes(idx)}
              wrap="truncate-end"
            >
              {listLine(t, inner - 1)}
            </Text>
          );
        })}
      </Box>
      <Text color={color.edge}>{"─".repeat(Math.min(inner, 120))}</Text>
      <Text color={color.faint} wrap="truncate-end">
        {searching
          ? `/ ${query}▌`
          : query
            ? `/ ${query} · ${rowMatches.length}/${tools.length} match · n/N jump · esc clears`
            : (notice ?? `↑↓ select ${glyph.dot} ↵ open ${glyph.dot} / search ${glyph.dot} v export all ${glyph.dot} esc/^O close`)}
      </Text>
    </Box>
  );
}

/**
 * How a tool call reads in the transcript and the detail viewer: a short
 * label, its subject (command / path / pattern…), a few preview lines of the
 * result and, for edits, a compact diff. Pure so it can be unit-tested.
 */

import { t } from "../i18n.js";
import type { ToolRow } from "./state.js";
import { oneLine, toolTarget } from "./theme.js";

export function toolLabel(tool: Pick<ToolRow, "name" | "category" | "input">): string {
  const n = tool.name;
  // A pre-seal streaming row can exist before the wire carries the name.
  if (!n) return t("Tool");
  // apply_patch: label by what the patch does, not the tool name.
  if (n === "apply_patch" && tool.input && typeof tool.input === "object") {
    const patch = (tool.input as Record<string, unknown>).patch;
    if (typeof patch === "string") {
      const touches = patch
        .split(/\r?\n/)
        .map((line) => {
          if (line.startsWith("*** Add File: ")) return "add" as const;
          if (line.startsWith("*** Update File: ")) return "update" as const;
          if (line.startsWith("*** Delete File: ")) return "delete" as const;
          return null;
        })
        .filter((x): x is "add" | "update" | "delete" => x !== null);
      if (touches.length > 0 && touches.every((t) => t === "add")) return t("Write");
      if (touches.length > 0 && touches.every((t) => t === "delete")) return t("Delete");
      if (touches.length > 0) return t("Update");
    }
  }
  switch (tool.category) {
    case "bash":
      return n === "bash_output" ? t("Shell output") : n === "bash_kill" ? t("Stop shell") : n === "write_stdin" ? t("Shell input") : t("Bash");
    case "read":
      return t("Read");
    case "list":
      return t("List");
    case "search":
      return n === "glob" ? t("Glob") : n === "grep" ? t("Grep") : t("Search");
    case "edit":
      return t("Update");
    case "write":
      return t("Write");
    case "web":
      return n === "web_search" ? t("Web search") : t("Fetch");
    case "task": {
      if (n === "skill") return t("Skill");
      if (n === "team") return t("Team");
      if (n === "goal") return actionOf(tool.input) === "status" ? t("Goal status") : t("Start goal");
      if (n === "task_board") return t("Board task");
      if (n === "start_new_task") return t("New task");
      const action = actionOf(tool.input);
      if (action === "wait") return t("Wait subtask");
      if (action === "interrupt") return t("Interrupt subtask");
      if (action === "list") return t("List subtasks");
      return t("Task");
    }
    case "memory":
      return t("Memory");
    case "plan":
      return (tool.input as { action?: string } | undefined)?.action === "done" ? t("Plan ready") : t("Plan");
    case "ask":
      return t("Question");
    default: {
      const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(n);
      return mcp ? `${mcp[1]} · ${mcp[2]}` : n;
    }
  }
}

function field(input: unknown, ...keys: string[]): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

/** `action` of a tool call, when it has one. */
function actionOf(input: unknown): string | undefined {
  return field(input, "action");
}

/** The command for shell tools, verbatim (newlines kept). */
export function bashCommand(tool: Pick<ToolRow, "input">): string | undefined {
  return field(tool.input, "command", "cmd");
}

/** What the call acts on, on one line. */
export function toolSubject(tool: Pick<ToolRow, "name" | "category" | "input" | "target">): string {
  if (tool.category === "task") {
    const action = field(tool.input, "action");
    if (tool.name === "goal") {
      return (field(tool.input, "objective", "reason", "status") ?? tool.target).replace(/\s+/g, " ").trim();
    }
    if (tool.name === "task_board") {
      return (field(tool.input, "title", "id") ?? tool.target).replace(/\s+/g, " ").trim();
    }
    if (action === "wait" || action === "interrupt") {
      return (field(tool.input, "session_id") ?? tool.target).replace(/\s+/g, " ").trim();
    }
    if (action === "list") return "list";
    const objective = field(tool.input, "objective", "description", "prompt", "name") ?? tool.target;
    return objective.replace(/\s+/g, " ").trim();
  }
  if (tool.category === "bash") return (bashCommand(tool) ?? tool.target).trim();
  // Recompute from input so apply_patch shows files even when `target` was
  // empty (older sessions) or only held a truncated summary.
  return toolTarget(tool.input) || tool.target;
}

/** Sub-agent flavour for task calls ("explore", "worker"…), if given. */
export function agentType(tool: Pick<ToolRow, "input">): string | undefined {
  return field(tool.input, "agent_type", "subagent_type", "agent", "type");
}

export function outputLines(text: string | undefined): string[] {
  if (!text) return [];
  const lines = text
    .replace(/\r\n?/g, "\n")
    .replace(/\n+$/, "")
    .split("\n")
    .map((l) => l.trimEnd());
  return lines.length === 1 && lines[0] === "" ? [] : lines;
}

/**
 * Lines a human should see for a tool result.
 *
 * Shell output carries machine-facing bookkeeping the model needs but the
 * transcript should not print: a bare `exit_code: 0` above every successful
 * command reads as noise. The `[exit N]` line stays — it summarises a failure
 * the user has to know about.
 */
export function displayLines(tool: Pick<ToolRow, "category" | "resultText">): string[] {
  const lines = outputLines(tool.resultText);
  if (tool.category !== "bash") return lines;
  return lines.filter((l) => !/^exit_code: -?\d+$/.test(l.trim()));
}

/** Enough to describe a structured answer in the transcript; the viewer takes more. */
const MAX_SUMMARY_LINES = 12;

function isScalar(v: unknown): boolean {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function scalarText(v: unknown): string {
  return oneLine(String(v), 100);
}

/**
 * Parse a conclusion that carries a JSON answer, fenced or bare.
 *
 * Sub-agents asked for findings often answer with an object even when
 * `output_schema` was not set, so the parent receives `{ "repo": … }` as plain
 * text. Returns undefined for prose — markdown stays markdown.
 */
function parseStructured(text: string): unknown {
  const body = text
    .split("\n")
    .filter((l) => !/^\s*```/.test(l))
    .join("\n")
    .trim();
  if (!/^[[{]/.test(body)) return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
}

function flatten(value: unknown, prefix: string, out: string[], depth: number, max: number): void {
  if (out.length >= max) return;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${prefix}: (empty)`);
      return;
    }
    if (value.every(isScalar)) {
      for (const v of value) {
        if (out.length >= max) return;
        out.push(`${prefix}: ${scalarText(v)}`);
      }
      return;
    }
    out.push(`${prefix}: ${value.length} items`);
    if (depth < 1) {
      for (const [i, v] of value.entries()) {
        flatten(v, `${prefix}[${i}]`, out, depth + 1, max);
        if (out.length >= max) return;
      }
    }
    return;
  }
  if (isScalar(value)) {
    out.push(`${prefix}: ${scalarText(value)}`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= max) return;
      const key = prefix ? `${prefix}.${k}` : k;
      if (isScalar(v)) out.push(`${key}: ${scalarText(v)}`);
      else if (Array.isArray(v)) flatten(v, key, out, depth, max);
      else if (depth < 1) flatten(v, key, out, depth + 1, max);
      else out.push(`${key}: …`);
    }
  }
}

/**
 * Lines a human should read for a sub-agent conclusion.
 *
 * A JSON answer is flattened to `key: value` (arrays become `N items` or their
 * first entry) instead of printed verbatim — braces and quoted keys in the
 * transcript read as a formatting bug. A fenced JSON block inside otherwise
 * prose findings is expanded in place, and prose is returned line for line.
 */
export function conclusionLines(text: string | undefined, max = MAX_SUMMARY_LINES): string[] {
  if (!text) return [];
  const value = parseStructured(text);
  if (value !== undefined) {
    const out: string[] = [];
    flatten(value, "", out, 0, max);
    return out.length > 0 ? out : [oneLine(JSON.stringify(value), 120)];
  }
  return scanJson(text.replace(/\r\n?/g, "\n").replace(/\n+$/, ""), max);
}

const FENCE_LINE = /^\s*```(?:json)?[ \t]*$/;
const OMISSION_LINE = /^\[\.\.\. .*omitted/;

function unquoteJson(s: string): string {
  return s.replace(/\\"/g, '"').replace(/\\\\/g, "\\").replace(/\\n/g, " ").replace(/\\t/g, " ").trim();
}

/** Drop the wrapping quotes of a JSON string value; a cut value keeps its text. */
function stripQuotes(s: string): string {
  if (!s.startsWith('"')) return s;
  const end = s.endsWith('"') ? s.length - 1 : s.length;
  return s.slice(1, end);
}

/**
 * Read a JSON body that did not parse — usually because the spill cut it in
 * half. Keeps the indentation the pretty-printer produced and drops the
 * punctuation that made it read like a data dump.
 */
function salvageJson(lines: readonly string[], max: number): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    if (out.length >= max) break;
    const indent = /^[ \t]*/.exec(raw)?.[0] ?? "";
    const line = raw.trim().replace(/,$/, "");
    if (line === "" || /^[[\]{}]+$/.test(line) || line === "---") continue;
    const kv = /^"((?:[^"\\]|\\.)*)"\s*:\s*(.*)$/.exec(line);
    if (kv) {
      const value = kv[2]!.replace(/,$/, "").trim();
      const key = unquoteJson(kv[1]!);
      if (value === "" || /^[[{]$/.test(value)) out.push(`${indent}${key}:`);
      else out.push(`${indent}${key}: ${oneLine(unquoteJson(stripQuotes(value)), 100)}`);
      continue;
    }
    const item = /^"((?:[^"\\]|\\.)*)"$/.exec(line);
    out.push(`${indent}${item ? oneLine(unquoteJson(item[1]!), 100) : line}`);
  }
  return out;
}

function emitJsonBlock(lines: readonly string[], out: string[], max: number): void {
  if (lines.length === 0) return;
  const body = lines.join("\n").trim();
  if (body !== "" && /^[[{]/.test(body)) {
    try {
      flatten(JSON.parse(body) as unknown, "", out, 0, max);
      return;
    } catch {
      /* cut off — salvaged below */
    }
  }
  out.push(...salvageJson(lines, max));
}

/**
 * Expand each fenced JSON block in place, and salvage one the spill cut short.
 *
 * Findings often read "### Findings" and then dump the object; printing the
 * braces verbatim is what made the row look like an unformatted data dump. A
 * block that no longer closes is salvaged line by line, so a truncated report
 * still reads as `key: value` and keeps the "full output in artifact" pointer.
 */
function scanJson(text: string, max: number): string[] {
  const lines = text.split("\n");
  const out: string[] = [];
  if (!lines.some((l) => FENCE_LINE.test(l))) {
    // No fence: only a bare JSON document is ours to flatten.
    if (!/^[[{]/.test(text.trim())) return lines;
    emitJsonBlock(
      lines.filter((l) => !OMISSION_LINE.test(l.trim())),
      out,
      max,
    );
    const marker = lines.find((l) => OMISSION_LINE.test(l.trim()));
    if (marker) out.push(marker.trim());
    return out.length > 0 ? out : [oneLine(text, 120)];
  }
  let block: string[] | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (block) {
      if (FENCE_LINE.test(line)) {
        emitJsonBlock(block, out, max);
        block = null;
        continue;
      }
      if (OMISSION_LINE.test(trimmed)) {
        emitJsonBlock(block, out, max);
        block = null;
        out.push(trimmed);
        continue;
      }
      block.push(line);
      continue;
    }
    if (FENCE_LINE.test(line)) {
      block = [];
      continue;
    }
    out.push(line.trimEnd());
  }
  if (block !== null) emitJsonBlock(block, out, max);
  return out;
}

export interface Preview {
  lines: string[];
  /** Lines not shown in the preview (viewer has them). */
  hidden: number;
  tone: "normal" | "error" | "faint";
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * Shorten known harness stubs (interrupt / invalid args / deny / …) for the
 * transcript. Display-only — model-facing English in the event log is unchanged.
 */
export function harnessResultPreview(text: string | undefined): { line: string; tone: "faint" | "error" } | undefined {
  if (!text) return undefined;
  if (text.startsWith("[interrupted:")) {
    if (text.includes("outcome is UNKNOWN") || text.includes("result was recorded")) {
      return {
        line: "Interrupted: outcome unknown — verify state before retrying.",
        tone: "faint",
      };
    }
    if (text.includes("user message was injected")) {
      return {
        line: "Interrupted: a new message arrived before this tool started — safe to retry.",
        tone: "faint",
      };
    }
    if (text.includes("before this tool started")) {
      return {
        line: "Interrupted: this tool never started — safe to retry.",
        tone: "faint",
      };
    }
    return { line: "Interrupted.", tone: "faint" };
  }
  const invalid = /^invalid arguments for tool (\S+):\n([\s\S]*?)\nFix the arguments and call the tool again\.?\s*$/.exec(text);
  if (invalid) {
    const issues = invalid[2]!.trim().split("\n").slice(0, 3).join(" ");
    return {
      line: `Invalid arguments for ${invalid[1]}: ${issues}`,
      tone: "error",
    };
  }
  const denied = /^permission denied for tool (\S+)\s*$/.exec(text);
  if (denied) return { line: `Permission denied for ${denied[1]}`, tone: "error" };
  const unknown = /^unknown tool: (.+)$/.exec(text);
  if (unknown) return { line: `Unknown tool: ${unknown[1]}`, tone: "error" };
  if (/^This tool call was cut off by the output-token limit/.test(text)) {
    return {
      line: t("Tool call truncated by output limit — not executed. For large files, split content into chunks with write_file and append: true."),
      tone: "error",
    };
  }
  if (/^This tool call's arguments were not valid JSON/.test(text)) {
    return {
      line: t("Tool call arguments were not valid JSON — not executed."),
      tone: "error",
    };
  }
  // apply_patch multiline failures — localize the stable English head.
  const applyFailed = /^apply failed \(no files written\): ([\s\S]+)$/.exec(text);
  if (applyFailed) {
    const detail = applyFailed[1]!;
    if (detail.includes("context/removed lines not found")) {
      return {
        line: `apply failed: hunk context/removed lines not found${/Closest in file:/.test(detail) ? t(" (see closest snippet)") : ""}.`,
        tone: "error",
      };
    }
    if (detail.includes("ambiguous match")) {
      return {
        line: "apply failed: hunk matched ambiguously — add more context.",
        tone: "error",
      };
    }
    const one = detail.split("\n")[0] ?? detail;
    return {
      line: `apply failed: ${one.slice(0, 140)}${one.length > 140 ? "…" : ""}`,
      tone: "error",
    };
  }

  // edit_file stubs — shorten; keep strategy + first detail.
  const editFailed = /^edit_file failed \(([^)]+)\): (.+)\. No changes were written\.\s*$/.exec(text);
  if (editFailed) {
    const detail = editFailed[2]!;
    const identical = detail.includes("search and replace are identical");
    return {
      line: identical
        ? t("edit_file failed ({kind}): search and replace are identical — no changes written.", { kind: editFailed[1]! })
        : `edit_file failed (${editFailed[1]}): ${detail.slice(0, 120)}${detail.length > 120 ? "…" : ""}`,
      tone: "error",
    };
  }
  if (/^edit_file: no changes to apply on /.test(text)) {
    return { line: text.replace(/\s*$/, ""), tone: "error" };
  }
  if (/was modified on disk while applying the edit/.test(text)) {
    return {
      line: t("edit_file failed: file changed on disk — re-read and retry."),
      tone: "error",
    };
  }
  return undefined;
}

/** Result preview under a finished tool row. */
export function resultPreview(tool: ToolRow, max = 4): Preview {
  const harness = harnessResultPreview(tool.resultText);
  if (harness) {
    return { lines: [harness.line], hidden: 0, tone: harness.tone };
  }
  const lines = displayLines(tool);
  if (tool.status === "error") {
    const shown = lines.slice(0, Math.max(max, 6));
    return {
      lines: shown.length ? shown : [t("(failed with no output)")],
      hidden: lines.length - shown.length,
      tone: "error",
    };
  }
  switch (tool.category) {
    case "bash": {
      if (lines.length === 0) return { lines: [t("(no output)")], hidden: 0, tone: "faint" };
      // Tail, not head: test summaries and error trails live at the end of
      // command output, so a collapsed preview that shows the first lines
      // consistently hides the one line the user is looking for.
      const shown = lines.slice(-max);
      return {
        lines: shown,
        hidden: lines.length - shown.length,
        tone: "normal",
      };
    }
    case "read":
      return {
        lines: [`Read ${plural(lines.length, "line")}`],
        hidden: 0,
        tone: "faint",
      };
    case "list":
      return {
        lines: [plural(lines.filter((l) => l.trim()).length, "entry", "entries")],
        hidden: 0,
        tone: "faint",
      };
    case "search": {
      const hits = lines.filter((l) => l.trim()).length;
      return {
        lines: [hits === 0 ? t("No matches") : plural(hits, "result")],
        hidden: 0,
        tone: "faint",
      };
    }
    case "edit":
    case "write":
    case "plan":
    case "task":
      return { lines: [], hidden: 0, tone: "faint" };
    default: {
      const shown = lines.slice(0, 2);
      return {
        lines: shown,
        hidden: lines.length - shown.length,
        tone: "faint",
      };
    }
  }
}

export interface DiffLine {
  sign: "+" | "-" | " ";
  text: string;
}

function editPairs(input: unknown): { before: string; after: string }[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  const pairs: { before: string; after: string }[] = [];
  const one = (e: Record<string, unknown>): void => {
    const before = e.search ?? e.old_string ?? e.old_str;
    const after = e.replace ?? e.new_string ?? e.new_str;
    if (typeof before === "string" || typeof after === "string") {
      pairs.push({
        before: typeof before === "string" ? before : "",
        after: typeof after === "string" ? after : "",
      });
    }
  };
  one(o);
  if (Array.isArray(o.edits)) for (const e of o.edits) if (e && typeof e === "object") one(e as Record<string, unknown>);
  return pairs;
}

/** A compact diff for edit/write calls, built from the tool input. */
export function editDiff(tool: Pick<ToolRow, "category" | "input">, max = 12): { lines: DiffLine[]; hidden: number } {
  const out: DiffLine[] = [];
  if (tool.category === "write") {
    const content = field(tool.input, "content");
    for (const l of outputLines(content)) out.push({ sign: "+", text: l });
  } else if (tool.category === "edit") {
    for (const { before, after } of editPairs(tool.input)) {
      const a = before.replace(/\n$/, "").split("\n");
      const b = after.replace(/\n$/, "").split("\n");
      let head = 0;
      while (head < a.length && head < b.length && a[head] === b[head]) head++;
      let tail = 0;
      while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
      if (head > 0) out.push({ sign: " ", text: a[head - 1]! });
      for (const l of a.slice(head, a.length - tail)) out.push({ sign: "-", text: l });
      for (const l of b.slice(head, b.length - tail)) out.push({ sign: "+", text: l });
      if (tail > 0) out.push({ sign: " ", text: a[a.length - tail]! });
    }
  }
  return { lines: out.slice(0, max), hidden: Math.max(0, out.length - max) };
}

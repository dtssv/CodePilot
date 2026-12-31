import type { ToolResultDisplay } from "./toolResultDisplay.js";

/** First-line / prefix templates where a stable English head is followed by hints. */
export function localizeByPrefix(raw: string, t: (key: string) => string): ToolResultDisplay | null {
  const first = raw.split("\n")[0] ?? raw;
  const rest = raw.slice(first.length); // keep leading \n + hint lines

  const enoent = /^ENOENT: (.+) \((.+)\)$/.exec(first);
  if (enoent) {
    return {
      text: t("ENOENT: $1 ($2)").replace("$1", enoent[1]!).replace("$2", enoent[2]!) + rest,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  if (raw.includes("\n\n[sandbox] Write blocked by the OS jail")) {
    const head = raw.split("\n\n[sandbox] Write blocked by the OS jail")[0] ?? raw;
    return {
      text: `${head}\n\n${t("The sandbox blocked a write outside the allowed folders.")}`,
      kind: "harness_error",
      labelKey: "error",
    };
  }
  if (raw.includes("\n\n[sandbox] This looks like a network failure caused by the OS jail")) {
    const head = raw.split("\n\n[sandbox] This looks like a network failure caused by the OS jail")[0] ?? raw;
    return {
      text: `${head}\n\n${t("The sandbox blocked network access for this command.")}`,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  const reformatted = /^(.+?) was reformatted by (.+?); re-read it before editing text you have not seen since\.\s*$/.exec(first);
  if (reformatted) {
    return {
      text: t("$PATH was reformatted by $TOOL.").replace("$PATH", reformatted[1]!).replace("$TOOL", reformatted[2]!) + rest,
      kind: "raw",
      labelKey: "result",
    };
  }

  const tooLarge = /^file too large: (.+) is (.+) bytes /.exec(first);
  if (tooLarge) {
    return {
      text: t("file too large: $1 is $2 bytes (over read limit). Use a tighter window or raise maxReadBytes.")
        .replace("$1", tooLarge[1]!)
        .replace("$2", tooLarge[2]!),
      kind: "harness_error",
      labelKey: "error",
    };
  }

  if (raw.startsWith("delivery_root: refusing write to ")) {
    const m = /^delivery_root: refusing write to (.+)\.?$/.exec(first.trim());
    if (m) {
      const roots = /^This task's delivery roots are:\n([\s\S]*?)(?:\nPut intentional|\n*$)/.exec(rest.replace(/^\n/, ""));
      const header = t("Could not write $PATH: it is outside this task's allowed folders.").replace("$PATH", m[1]!);
      return {
        text: roots ? `${header}\n${roots[1]!.trimEnd()}` : header,
        kind: "harness_error",
        labelKey: "error",
      };
    }
  }

  // Refused: … family (task nesting / harness_bridge depth)
  if (first.startsWith("unknown job: ")) {
    const m = /^unknown job: ([^.\s]+)\.?([\s\S]*)$/.exec(first);
    if (m) {
      return {
        text: t("unknown job: $1").replace("$1", m[1]!) + m[2]! + rest,
        kind: "harness_error",
        labelKey: "error",
      };
    }
  }

  if (first.startsWith("Refused: ")) {
    return {
      text: t("Refused: $1").replace("$1", first.slice("Refused: ".length)) + rest,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  return null;
}

const FENCE_LINE = /^\s*```(?:json)?[ \t]*$/;
const OMISSION_LINE = /^\[\.\.\. .*omitted/;

function isScalarValue(v: unknown): boolean {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function scalarLine(v: unknown, max = 160): string {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : String(v);
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** `key: value` for scalars, `N items` for arrays — never braces or quoted keys. */
function flattenJson(value: unknown, prefix: string, out: string[], depth: number, max: number): void {
  if (out.length >= max) return;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${prefix}: (empty)`);
      return;
    }
    if (value.every(isScalarValue)) {
      for (const v of value) {
        if (out.length >= max) return;
        out.push(`${prefix}: ${scalarLine(v)}`);
      }
      return;
    }
    out.push(`${prefix}: ${value.length} items`);
    if (depth < 1) {
      for (const [i, v] of value.entries()) {
        flattenJson(v, `${prefix}[${i}]`, out, depth + 1, max);
        if (out.length >= max) return;
      }
    }
    return;
  }
  if (isScalarValue(value)) {
    out.push(`${prefix}: ${scalarLine(value)}`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= max) return;
      const key = prefix ? `${prefix}.${k}` : k;
      if (isScalarValue(v)) out.push(`${key}: ${scalarLine(v)}`);
      else if (Array.isArray(v)) flattenJson(v, key, out, depth, max);
      else if (depth < 1) flattenJson(v, key, out, depth + 1, max);
      else out.push(`${key}: …`);
    }
  }
}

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
      else out.push(`${indent}${key}: ${scalarLine(unquoteJson(stripQuotes(value)))}`);
      continue;
    }
    const item = /^"((?:[^"\\]|\\.)*)"$/.exec(line);
    out.push(`${indent}${item ? scalarLine(unquoteJson(item[1]!)) : line}`);
  }
  return out;
}

function emitBlock(lines: readonly string[], out: string[], max: number): void {
  if (lines.length === 0) return;
  const body = lines.join("\n").trim();
  if (body !== "" && /^[[{]/.test(body)) {
    try {
      flattenJson(JSON.parse(body) as unknown, "", out, 0, max);
      return;
    } catch {
      /* cut off — salvaged below */
    }
  }
  out.push(...salvageJson(lines, max));
}

/**
 * Flatten the JSON a sub-agent reported as its findings.
 *
 * Sub-agents often answer with a structured object even when `output_schema`
 * was not set, so the parent's `task` result carries `{ "repo": … }` as text —
 * braces and quoted keys in the transcript read as a formatting bug. Each
 * complete JSON block (fenced, or the bare object a single-task result appends)
 * becomes `key: value`. Applied to `task`/`team` only: a `read_file` of a
 * `.json` file must stay verbatim.
 */
export function collapseStructuredReport(text: string, max = 40): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const hasFence = lines.some((l) => FENCE_LINE.test(l));
  if (!hasFence && !/^[[{]/.test(text.trim())) return text;

  const out: string[] = [];
  let block: string[] | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (block) {
      if (FENCE_LINE.test(line)) {
        emitBlock(block, out, max);
        block = null;
        continue;
      }
      // The spill cut the body: salvage what is left, keep the pointer.
      if (OMISSION_LINE.test(trimmed)) {
        emitBlock(block, out, max);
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
    out.push(line);
  }
  if (block !== null) emitBlock(block, out, max);
  return out.join("\n");
}

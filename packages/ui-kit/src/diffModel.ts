/** Unified review model for a computed before/after diff, including inline spans. */

export type DiffSpanKind = "same" | "add" | "del";

export interface DiffSpan {
  kind: DiffSpanKind;
  text: string;
}

export interface DiffModelLine {
  kind: "context" | "add" | "remove" | "meta";
  text: string;
  oldNo?: number | undefined;
  newNo?: number | undefined;
  spans: DiffSpan[];
}

export interface DiffModel {
  path?: string | undefined;
  /** Previous path for a rename; absent for a non-rename. */
  oldPath?: string | undefined;
  isNew?: boolean | undefined;
  isDeleted?: boolean | undefined;
  isRename?: boolean | undefined;
  binary: boolean;
  missingNewline: boolean;
  lines: DiffModelLine[];
  added: number;
  removed: number;
}

const BINARY_PROBE = /\0/;
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface RawLine {
  kind: DiffModelLine["kind"];
  text: string;
  oldNo?: number | undefined;
  newNo?: number | undefined;
}

function splitLines(text: string): {
  lines: string[];
  missingNewline: boolean;
} {
  if (text.length === 0) return { lines: [], missingNewline: false };
  const missingNewline = !text.endsWith("\n");
  const lines = text.replace(/\n$/, "").split("\n");
  return { lines, missingNewline };
}

function tokenize(line: string): string[] {
  return line.split(/(\s+)/).filter((part) => part.length > 0);
}

/** Word-level spans between a removed line and the added line that replaced it. */
export function inlineSpans(before: string, after: string): { remove: DiffSpan[]; add: DiffSpan[] } {
  const a = tokenize(before);
  const b = tokenize(after);
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const remove: DiffSpan[] = [];
  const add: DiffSpan[] = [];
  const push = (list: DiffSpan[], kind: DiffSpanKind, text: string): void => {
    const last = list[list.length - 1];
    if (last && last.kind === kind) last.text += text;
    else list.push({ kind, text });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(remove, "same", a[i]!);
      push(add, "same", b[j]!);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      push(remove, "del", a[i]!);
      i += 1;
    } else {
      push(add, "add", b[j]!);
      j += 1;
    }
  }
  while (i < a.length) {
    push(remove, "del", a[i]!);
    i += 1;
  }
  while (j < b.length) {
    push(add, "add", b[j]!);
    j += 1;
  }
  return { remove, add };
}

function lcsPairs(before: string[], after: string[]): Array<[number, number]> {
  const rows = before.length + 1;
  const cols = after.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      dp[i]![j] = before[i] === after[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/**
 * Turn raw parsed lines into model lines, pairing each contiguous remove block
 * with the add block that follows it so changed words carry inline spans.
 */
function modelLinesFromRaw(raw: readonly RawLine[]): { lines: DiffModelLine[]; added: number; removed: number } {
  const lines: DiffModelLine[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  while (i < raw.length) {
    const entry = raw[i]!;
    if (entry.kind === "remove") {
      const removes: RawLine[] = [];
      while (i < raw.length && raw[i]!.kind === "remove") removes.push(raw[i++]!);
      const adds: RawLine[] = [];
      while (i < raw.length && raw[i]!.kind === "add") adds.push(raw[i++]!);
      const paired = Math.min(removes.length, adds.length);
      for (let k = 0; k < removes.length; k++) {
        const r = removes[k]!;
        if (k < paired) {
          const spans = inlineSpans(r.text, adds[k]!.text);
          lines.push({
            kind: "remove",
            text: r.text,
            ...(r.oldNo !== undefined ? { oldNo: r.oldNo } : {}),
            spans: spans.remove,
          });
          removed += 1;
        } else {
          lines.push({
            kind: "remove",
            text: r.text,
            ...(r.oldNo !== undefined ? { oldNo: r.oldNo } : {}),
            spans: [{ kind: "del", text: r.text }],
          });
          removed += 1;
        }
      }
      for (let k = 0; k < adds.length; k++) {
        const a = adds[k]!;
        if (k < paired) {
          const spans = inlineSpans(removes[k]!.text, a.text);
          lines.push({
            kind: "add",
            text: a.text,
            ...(a.newNo !== undefined ? { newNo: a.newNo } : {}),
            spans: spans.add,
          });
        } else {
          lines.push({
            kind: "add",
            text: a.text,
            ...(a.newNo !== undefined ? { newNo: a.newNo } : {}),
            spans: [{ kind: "add", text: a.text }],
          });
        }
        added += 1;
      }
      continue;
    }
    if (entry.kind === "add") {
      const adds: RawLine[] = [];
      while (i < raw.length && raw[i]!.kind === "add") adds.push(raw[i++]!);
      for (const a of adds) {
        lines.push({
          kind: "add",
          text: a.text,
          ...(a.newNo !== undefined ? { newNo: a.newNo } : {}),
          spans: [{ kind: "add", text: a.text }],
        });
        added += 1;
      }
      continue;
    }
    if (entry.kind === "context") {
      lines.push({
        kind: "context",
        text: entry.text,
        ...(entry.oldNo !== undefined ? { oldNo: entry.oldNo } : {}),
        ...(entry.newNo !== undefined ? { newNo: entry.newNo } : {}),
        spans: [{ kind: "same", text: entry.text }],
      });
    } else {
      lines.push({
        kind: "meta",
        text: entry.text,
        spans: [{ kind: "same", text: entry.text }],
      });
    }
    i += 1;
  }
  return { lines, added, removed };
}

/** Parse a unified preview (`---`/`+++`/`@@`/`+`/`-`/` `) into the review model. */
export function parseUnifiedPreview(preview: string, path?: string): DiffModel {
  const normalized = preview.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const raw: RawLine[] = [];
  let oldNo: number | undefined;
  let newNo: number | undefined;
  let missingNewline = false;
  for (const line of rawLines) {
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("@@") || line.startsWith("…")) {
      const header = HUNK_HEADER.exec(line);
      if (header) {
        oldNo = Number(header[1]);
        newNo = Number(header[2]);
      }
      raw.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("\\")) {
      missingNewline = true;
      raw.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("-")) {
      raw.push({ kind: "remove", text: line.slice(1), ...(oldNo !== undefined ? { oldNo } : {}) });
      if (oldNo !== undefined) oldNo += 1;
      continue;
    }
    if (line.startsWith("+")) {
      raw.push({ kind: "add", text: line.slice(1), ...(newNo !== undefined ? { newNo } : {}) });
      if (newNo !== undefined) newNo += 1;
      continue;
    }
    const text = line.startsWith(" ") ? line.slice(1) : line;
    if (text.length === 0 && line.length === 0) continue;
    raw.push({
      kind: "context",
      text,
      ...(oldNo !== undefined ? { oldNo } : {}),
      ...(newNo !== undefined ? { newNo } : {}),
    });
    if (oldNo !== undefined) oldNo += 1;
    if (newNo !== undefined) newNo += 1;
  }
  const { lines, added, removed } = modelLinesFromRaw(raw);
  return {
    ...(path ? { path } : {}),
    binary: false,
    missingNewline: missingNewline || preview.includes("No newline at end of file"),
    lines,
    added,
    removed,
  };
}

/** Compute a reviewable diff from two file bodies. */
export function buildDiffModel(before: string, after: string, path?: string): DiffModel {
  if (BINARY_PROBE.test(before) || BINARY_PROBE.test(after)) {
    return {
      ...(path ? { path } : {}),
      binary: true,
      missingNewline: false,
      lines: [
        {
          kind: "meta",
          text: "binary file",
          spans: [{ kind: "same", text: "binary file" }],
        },
      ],
      added: 0,
      removed: 0,
    };
  }
  const left = splitLines(before);
  const right = splitLines(after);
  const pairs = lcsPairs(left.lines, right.lines);
  const raw: RawLine[] = [];
  let i = 0;
  let j = 0;
  const flushGap = (iEnd: number, jEnd: number): void => {
    for (let k = i; k < iEnd; k++) {
      raw.push({ kind: "remove", text: left.lines[k]!, oldNo: k + 1 });
    }
    for (let k = j; k < jEnd; k++) {
      raw.push({ kind: "add", text: right.lines[k]!, newNo: k + 1 });
    }
  };
  for (const [pi, pj] of pairs) {
    flushGap(pi, pj);
    raw.push({ kind: "context", text: left.lines[pi]!, oldNo: pi + 1, newNo: pj + 1 });
    i = pi + 1;
    j = pj + 1;
  }
  flushGap(left.lines.length, right.lines.length);
  const missingNewline = left.missingNewline || right.missingNewline;
  if (missingNewline) {
    raw.push({ kind: "meta", text: "\\ No newline at end of file" });
  }
  const { lines, added, removed } = modelLinesFromRaw(raw);
  return {
    ...(path ? { path } : {}),
    binary: false,
    missingNewline,
    lines,
    added,
    removed,
  };
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1);
  return body.replace(/\\(["\\tn])/g, (_match, esc: string) => {
    switch (esc) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "\\":
        return "\\";
      case '"':
        return '"';
      default:
        return esc;
    }
  });
}

/** Parse a `diff --git a/<old> b/<new>` header line. */
export function parseGitDiffHeader(line: string): { oldPath: string; newPath: string } | null {
  const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
  if (!match) return null;
  return { oldPath: unquoteGitPath(match[1]!), newPath: unquoteGitPath(match[2]!) };
}

function splitGitSections(diff: string): string[][] {
  const lines = diff.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const sections: string[][] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) sections.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current);
  return sections;
}

interface SectionMeta {
  oldPath?: string | undefined;
  newPath?: string | undefined;
  isNew: boolean;
  isDeleted: boolean;
  isRename: boolean;
  binary: boolean;
}

function parseSectionMeta(headerLine: string, lines: readonly string[]): SectionMeta {
  const header = parseGitDiffHeader(headerLine);
  const meta: SectionMeta = {
    oldPath: header?.oldPath,
    newPath: header?.newPath,
    isNew: false,
    isDeleted: false,
    isRename: Boolean(header && header.oldPath !== header.newPath),
    binary: false,
  };
  for (const line of lines) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("new file mode")) meta.isNew = true;
    else if (line.startsWith("deleted file mode")) meta.isDeleted = true;
    else if (line.startsWith("rename from ")) {
      meta.oldPath = unquoteGitPath(line.slice("rename from ".length));
      meta.isRename = true;
    } else if (line.startsWith("rename to ")) {
      meta.newPath = unquoteGitPath(line.slice("rename to ".length));
      meta.isRename = true;
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      meta.binary = true;
    }
  }
  return meta;
}

function parseSectionHunks(lines: readonly string[]): { raw: RawLine[]; missingNewline: boolean; sawHunk: boolean } {
  const raw: RawLine[] = [];
  let missingNewline = false;
  let inHunk = false;
  let oldNo: number | undefined;
  let newNo: number | undefined;
  for (const line of lines) {
    if (!inHunk) {
      if (!line.startsWith("@@")) continue;
      inHunk = true;
      const header = HUNK_HEADER.exec(line);
      if (header) {
        oldNo = Number(header[1]);
        newNo = Number(header[2]);
      }
      raw.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("@@")) {
      const header = HUNK_HEADER.exec(line);
      if (header) {
        oldNo = Number(header[1]);
        newNo = Number(header[2]);
      }
      raw.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("\\")) {
      missingNewline = true;
      raw.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("-")) {
      raw.push({ kind: "remove", text: line.slice(1), ...(oldNo !== undefined ? { oldNo } : {}) });
      if (oldNo !== undefined) oldNo += 1;
      continue;
    }
    if (line.startsWith("+")) {
      raw.push({ kind: "add", text: line.slice(1), ...(newNo !== undefined ? { newNo } : {}) });
      if (newNo !== undefined) newNo += 1;
      continue;
    }
    if (line.startsWith(" ")) {
      raw.push({
        kind: "context",
        text: line.slice(1),
        ...(oldNo !== undefined ? { oldNo } : {}),
        ...(newNo !== undefined ? { newNo } : {}),
      });
      if (oldNo !== undefined) oldNo += 1;
      if (newNo !== undefined) newNo += 1;
      continue;
    }
    if (line.length === 0) {
      raw.push({
        kind: "context",
        text: "",
        ...(oldNo !== undefined ? { oldNo } : {}),
        ...(newNo !== undefined ? { newNo } : {}),
      });
      if (oldNo !== undefined) oldNo += 1;
      if (newNo !== undefined) newNo += 1;
    }
  }
  return { raw, missingNewline, sawHunk: inHunk };
}

/** Parse a full `git diff` into one review model per file, including rename,
 * binary, missing-newline and inline-span metadata. */
export function parseGitDiffModels(diff: string): DiffModel[] {
  return splitGitSections(diff).map((section) => {
    const [header, ...body] = section;
    const meta = parseSectionMeta(header!, body);
    const path = meta.newPath ?? meta.oldPath;
    if (meta.binary) {
      const lines: DiffModelLine[] = [
        {
          kind: "meta",
          text: "binary file",
          spans: [{ kind: "same", text: "binary file" }],
        },
      ];
      return {
        ...(path !== undefined ? { path } : {}),
        ...(meta.oldPath && meta.oldPath !== path ? { oldPath: meta.oldPath } : {}),
        isNew: meta.isNew,
        isDeleted: meta.isDeleted,
        isRename: meta.isRename,
        binary: true,
        missingNewline: false,
        lines,
        added: 0,
        removed: 0,
      };
    }
    const parsed = parseSectionHunks(body);
    const { lines, added, removed } = modelLinesFromRaw(parsed.raw);
    return {
      ...(path !== undefined ? { path } : {}),
      ...(meta.oldPath && meta.oldPath !== path ? { oldPath: meta.oldPath } : {}),
      isNew: meta.isNew,
      isDeleted: meta.isDeleted,
      isRename: meta.isRename,
      binary: false,
      missingNewline: parsed.missingNewline,
      lines,
      added,
      removed,
    };
  });
}

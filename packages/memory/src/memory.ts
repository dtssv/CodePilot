// Memory: read & write project + user durable notes.
//
// Project: `~/.codepilot/projects/<hash>/MEMORY.md`; user: `~/.codepilot/MEMORY.md`.
// Four canonical sections (Project context, Rules, Architecture decisions,
// Discovered durable knowledge); parser also tolerates arbitrary `## <title>`.

import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { resolveRepoRoot } from "@codepilot/platform/worktree.js";
import { projectTrust } from "@codepilot/trust/projectTrust.js";
import { type RedactionPattern, redactSecrets } from "@codepilot/trust/redact.js";
import {
  type AutoMemoryCategory,
  type AutoMemoryConfig,
  normalizeMemoryText,
  resolveMemoryTopic,
  withMemoryWriteLock,
  writeAdHocMemoryNote,
} from "./autoMemory.js";

/** Options carried with a memory_write tool call into the sink. */
export interface MemoryWriteOpts {
  topic?: string | undefined;
  category?: AutoMemoryCategory | undefined;
}

/** Durable memory write endpoint; the session wires FileMemorySink into the tool. */
export interface MemorySink {
  write(scope: "project" | "user", title: string, content: string, section?: string, opts?: MemoryWriteOpts): Promise<string>;
}

/** Legacy / shareable name still *read* from the workspace tree. */
const PROJECT_MEMORY_NAME = "CODEPILOT.md";
/** Also recognised as project memory (AGENTS.md). */
const AGENTS_MEMORY_NAME = "AGENTS.md";

/**
 * Instruction-file candidates read at each directory level, in precedence order
 * (first = highest). Override/local variants win over the formal file of the
 * same family; identical content is read only once.
 */
const MEMORY_CANDIDATE_NAMES = [PROJECT_MEMORY_NAME, "AGENTS.override.md", AGENTS_MEMORY_NAME, "CLAUDE.local.md", "CLAUDE.md"] as const;
/** Agent-written project memory filename under the project-state root. */
const PROJECT_STATE_MEMORY_NAME = "MEMORY.md";
export const USER_MEMORY_PATH = join(homedir(), ".codepilot", "MEMORY.md");

/** Where `memory_write(scope=project)` persists — not the workspace. */
export function projectMemoryPath(cwd: string): string {
  return projectStatePath(cwd, PROJECT_STATE_MEMORY_NAME);
}

/** Canonical sections for CODEPILOT.md / MEMORY.md. */
export const MEMORY_SECTIONS = ["Project context", "Rules", "Architecture decisions", "Discovered durable knowledge"] as const;

type MemorySection = (typeof MEMORY_SECTIONS)[number];

export interface MemoryContents {
  /** Workspace instruction files (CODEPILOT.md / AGENTS.md / CLAUDE.md, nearest
   * first). Injected verbatim — these are the repo's rules, not notes. */
  instructions?: string | undefined;
  project?: string | undefined;
  user?: string | undefined;
  /** Progressive index (~/.codepilot/memory/<hash>/MEMORY.md) — bullets + topic paths. */
  progressive?: string | undefined;
}

/** A single section's contents, parsed from a memory file. */
interface ParsedMemory {
  /** Map of section name → body. Always contains all MEMORY_SECTIONS keys. */
  sections: Record<MemorySection, string>;
  /** Sections outside the canonical four (legacy / ad-hoc). */
  extras: Array<{ title: string; body: string }>;
  /** True if the original file lacked any `## <title>` headers. */
  unstructured: boolean;
  /** Raw text for callers that want to fall back to the full file. */
  raw: string;
}

/** Read project + user memory files. Missing files yield undefined.
 * Project scope is the per-project state file (not `<cwd>/CODEPILOT.md`). */
export async function readMemory(cwd: string): Promise<MemoryContents> {
  const [project, user] = await Promise.all([
    readFile(projectMemoryPath(cwd), "utf-8").catch(() => undefined),
    readFile(USER_MEMORY_PATH, "utf-8").catch(() => undefined),
  ]);
  const out: MemoryContents = {};
  if (project !== undefined) out.project = project;
  if (user !== undefined) out.user = user;
  return out;
}

/**
 * Hierarchical project memory: walk from `cwd` upward collecting instruction
 * files (nearest first, annotated with source), stopping at the git toplevel
 * (or home with `walkToHome`). `@path` tokens expand inline, up to 4 hops.
 */
/** One instruction file discovered in the ancestor walk, with its source
 * path — the per-file identity edit-triggered injection dedupes on. */
export interface InstructionLayer {
  /** Absolute path of the instruction file this layer came from. */
  source: string;
  /** Annotated layer text (`<!-- from … -->` marker + expanded content). */
  text: string;
}

/** Collect instruction files walking upward from `cwd` (nearest first),
 * stopping at the repo ceiling. Empty for a project the user has not trusted:
 * this is the only reader of instruction files, so nothing can bypass the
 * check. The edit-triggered injection calls it for the edited directory, which
 * may belong to another project with a decision of its own. */
export async function collectInstructionLayers(
  cwd: string,
  opts?: { walkToHome?: boolean | undefined; trusted?: boolean | undefined },
): Promise<InstructionLayer[]> {
  if (!(opts?.trusted ?? projectTrust(cwd).trusted)) return [];
  const layers: InstructionLayer[] = [];
  const home = homedir();
  let start = resolve(cwd);
  try {
    // Match git's `--show-toplevel`, which reports the canonical (real) path;
    // without this the ceiling comparison fails under symlinked temp roots.
    start = realpathSync.native(start);
  } catch {
    /* cwd may not exist yet — fall back to the resolved path */
  }
  const ceiling = opts?.walkToHome ? home : ((await resolveRepoRoot(start)) ?? start);
  // Content already injected (trimmed) — dedup across names and levels.
  const seen = new Set<string>();
  let dir = start;
  for (let depth = 0; depth < 32; depth++) {
    // The candidate files at one ancestor are independent; read them together
    // and keep precedence ordering when deduplicating/injecting.
    const contents = await Promise.all(MEMORY_CANDIDATE_NAMES.map((name) => readFile(join(dir, name), "utf-8").catch(() => undefined)));
    for (let i = 0; i < MEMORY_CANDIDATE_NAMES.length; i++) {
      const name = MEMORY_CANDIDATE_NAMES[i]!;
      const content = contents[i];
      if (content === undefined) continue;
      const trimmed = content.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      // Expand @import tokens (relative to this file's directory).
      const expanded = await expandImports(content, dir, 0);
      layers.push({
        source: join(dir, name),
        text: `<!-- from ${join(dir, name)} -->\n${expanded.trim()}`,
      });
    }
    // Stop once we have processed the ceiling directory (git toplevel, or
    // home when walkToHome). Below the ceiling we always continue upward.
    if (dir === ceiling || dir === home) break;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return layers;
}

/** Separator between injected instruction layers. */
const INSTRUCTION_LAYER_SEPARATOR = "\n\n---\n\n";

/**
 * Hierarchical project memory as one joined string: walk from `cwd` upward
 * collecting instruction files (nearest first), stopping at the git toplevel
 * (or home with `walkToHome`).
 */
export async function readLayeredProjectMemory(cwd: string, opts?: { walkToHome?: boolean | undefined }): Promise<string | undefined> {
  const layers = await collectInstructionLayers(cwd, opts);
  if (layers.length === 0) return undefined;
  return layers.map((l) => l.text).join(INSTRUCTION_LAYER_SEPARATOR);
}

/** Default byte budget for injected workspace instructions: large enough for
 * real docs, small enough to keep the prompt prefix lean. */
const PROJECT_INSTRUCTIONS_MAX_BYTES = 32 * 1024;

/**
 * Layered workspace instructions capped to `maxBytes` for prompt injection.
 * Layers are nearest-first, so the cut drops the farthest (most generic) text;
 * the marker tells the model the rest is still on disk.
 */
export async function readProjectInstructions(
  cwd: string,
  opts?: {
    walkToHome?: boolean | undefined;
    maxBytes?: number | undefined;
    trusted?: boolean | undefined;
  },
): Promise<string | undefined> {
  const layers = await collectInstructionLayers(cwd, opts);
  if (layers.length === 0) return undefined;
  const max = opts?.maxBytes ?? PROJECT_INSTRUCTIONS_MAX_BYTES;
  if (max <= 0) return undefined;

  // Layered budget: drop the farthest (most generic) layer WHOLE before any
  // byte-cutting — a mid-layer scissor cut leaves orphaned half-sentences and
  // dangling structure the model cannot interpret, while a whole layer is a
  // coherent document whose absence is honestly explainable. Only when the
  // nearest layer alone exceeds the budget do we truncate bytes, because at
  // that point there is nothing left to drop.
  const sepBytes = Buffer.byteLength(INSTRUCTION_LAYER_SEPARATOR, "utf-8");
  const costOf = (arr: InstructionLayer[]): number =>
    arr.reduce((sum, l) => sum + Buffer.byteLength(l.text, "utf-8"), 0) + (arr.length > 0 ? sepBytes * (arr.length - 1) : 0);

  const kept = [...layers];
  while (kept.length > 1 && costOf(kept) > max) kept.pop();
  const dropped = layers.slice(kept.length);

  const notes: string[] = [];
  if (dropped.length > 0) {
    notes.push(`${dropped.length} outer instruction layer(s) omitted for budget: ${dropped.map((l) => l.source).join(", ")} — read_file them for the rest`);
  }

  let text = kept.map((l) => l.text).join(INSTRUCTION_LAYER_SEPARATOR);
  const buf = Buffer.from(text, "utf-8");
  if (buf.length > max) {
    // Back off to a UTF-8 boundary so a multi-byte char is never split.
    let end = max;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
    text = buf.subarray(0, end).toString("utf-8");
    notes.unshift(`instructions truncated at ${max} bytes of ${buf.length}; read_file the source files named in the <!-- from … --> markers for the rest`);
  }
  if (notes.length === 0) return text;
  return `${text}\n\n[... ${notes.join("; ")}]`;
}

/** Max recursion depth for @import expansion. */
const MAX_IMPORT_DEPTH = 4;
/** Regex matching `@path/to/file` tokens at the start of a line or after whitespace. */
const IMPORT_RE = /(?:^|\s)@([^\s@][^\s]*?)(?=\s|$)/gm;

/**
 * Expand `@path` imports in a memory file's text, relative to `baseDir`.
 * Recursion capped at MAX_IMPORT_DEPTH; a visited set guards cycles. Missing
 * files are left as-is so the model sees the literal `@path`.
 */
async function expandImports(text: string, baseDir: string, depth: number): Promise<string> {
  if (depth >= MAX_IMPORT_DEPTH) return text;
  const out: string[] = [];
  let last = 0;
  for (const m of text.matchAll(IMPORT_RE)) {
    const matchStart = m.index ?? 0;
    // Keep the text before the @token (including its leading whitespace).
    out.push(text.slice(last, matchStart));
    const rawPath = m[1]!;
    // Resolve ~ to home, otherwise relative to baseDir.
    const resolved = rawPath.startsWith("~") ? join(homedir(), rawPath.slice(1)) : resolve(baseDir, rawPath);
    try {
      const imported = await readFile(resolved, "utf-8");
      // Recurse, relative to the imported file's directory.
      const sub = await expandImports(imported, dirname(resolved), depth + 1);
      out.push(`<!-- @import ${rawPath} from ${resolved} -->\n${sub.trim()}`);
    } catch {
      // Missing import — leave the literal token so the model can see it.
      out.push(`@${rawPath}`);
    }
    last = (m.index ?? 0) + m[0]!.length;
  }
  out.push(text.slice(last));
  return out.join("");
}

/** Parse a memory file's markdown into sections. Tolerant of legacy content. */
export function parseMemory(raw: string | undefined): ParsedMemory {
  const empty: ParsedMemory = {
    sections: {
      "Project context": "",
      Rules: "",
      "Architecture decisions": "",
      "Discovered durable knowledge": "",
    },
    extras: [],
    unstructured: false,
    raw: raw ?? "",
  };
  if (!raw || !raw.trim()) return empty;
  const lines = raw.split(/\r?\n/);
  const headerRe = /^##\s+(.+?)\s*$/;
  const headerIndex: Array<{ title: string; line: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(headerRe);
    if (m) headerIndex.push({ title: m[1]!, line: i });
  }
  if (headerIndex.length === 0) {
    // Treat the whole file as "Project context".
    return {
      sections: { ...empty.sections, "Project context": raw.trim() },
      extras: [],
      unstructured: true,
      raw,
    };
  }
  const sections: Record<MemorySection, string> = { ...empty.sections };
  const extras: Array<{ title: string; body: string }> = [];
  for (let i = 0; i < headerIndex.length; i++) {
    const start = headerIndex[i]!.line + 1;
    const end = i + 1 < headerIndex.length ? headerIndex[i + 1]!.line : lines.length;
    const body = lines.slice(start, end).join("\n").trim();
    const title = headerIndex[i]!.title.trim();
    const matched = MEMORY_SECTIONS.find((s) => s.toLowerCase() === title.toLowerCase());
    if (matched) {
      sections[matched] = body;
    } else {
      extras.push({ title, body });
    }
  }
  // Capture any preamble above the first `##` heading.
  const preamble = lines.slice(0, headerIndex[0]!.line).join("\n").trim();
  if (preamble) {
    extras.unshift({ title: "_preamble", body: preamble });
  }
  return { sections, extras, unstructured: false, raw };
}

/** Heading titles that mark a user-authored "compact instructions" block in a
 * project memory file (CODEPILOT.md / AGENTS.md / CLAUDE.md). Matched
 * case-insensitively; every matching section's body is collected. */
const COMPACT_INSTRUCTION_TITLES = ["compact instructions", "compaction instructions", "summary instructions", "压缩指令", "压缩说明"];

/**
 * Extract the user's "compact instructions" from layered project memory.
 * Returns the concatenated bodies (deduped) of every `## Compact Instructions`-style
 * section, or undefined when none is present.
 */
export async function readCompactInstructions(cwd: string, opts?: { walkToHome?: boolean | undefined }): Promise<string | undefined> {
  const raw = await readLayeredProjectMemory(cwd, opts);
  return extractCompactInstructions(raw);
}

/** Pull `## Compact Instructions` bodies out of already-loaded memory
 * markdown, without re-reading the filesystem. */
export function extractCompactInstructions(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const found: string[] = [];
  const seen = new Set<string>();
  // A layered file concatenates several documents with `---` separators; parse
  // the whole thing — `parseMemory` collects non-canonical `##` sections into
  // `extras`, which is exactly where a Compact Instructions block lands.
  const { extras } = parseMemory(raw);
  for (const { title, body } of extras) {
    if (!COMPACT_INSTRUCTION_TITLES.includes(title.trim().toLowerCase())) continue;
    // A layered document concatenates files with `---` separators and annotates
    // each with a `<!-- from <path> -->` comment. When a `## Compact
    // Instructions` section is the last one in its file, its body runs up to the
    // next file's `##` header, swallowing the separator + comment — strip those
    // trailing lines so only the instruction text remains.
    const trimmed = body
      .replace(/\n*(?:^|\n)\s*---\s*(?:\n|$)[\s\S]*$/m, "")
      .replace(/\n*<!--[\s\S]*?-->\s*$/g, "")
      .trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    found.push(trimmed);
  }
  return found.length > 0 ? found.join("\n\n") : undefined;
}

/** Best-effort mapping from a free-text title to a canonical section. */
export function classifySection(title: string, content: string): MemorySection {
  const t = `${title}\n${content}`.toLowerCase();
  if (/\b(rule|always|never|must|约束|规则|禁止)\b/.test(t)) return "Rules";
  if (/\b(architecture|design|decision|chose|chose|架构|设计|选择)\b/.test(t)) return "Architecture decisions";
  if (/\b(discovered|invariant|fact|known|knowledge|发现|事实)\b/.test(t)) return "Discovered durable knowledge";
  return "Project context";
}

/** File-backed sink. Honours the `section` argument.
 * Project entries go to `~/.codepilot/projects/<hash>/MEMORY.md`.
 * Also mirrors into the progressive `notes/` inbox under
 * `~/.codepilot/memory/<hash>/` (unless auto-memory is disabled). */
export class FileMemorySink implements MemorySink {
  constructor(
    private readonly cwd: string,
    private readonly opts?: {
      autoMemory?: AutoMemoryConfig | false | undefined;
      /** Deployment redaction patterns applied on top of the built-in floor. */
      redactPatterns?: readonly RedactionPattern[] | undefined;
    },
  ) {}

  async write(scope: "project" | "user", title: string, content: string, section?: string, writeOpts?: MemoryWriteOpts): Promise<string> {
    const path = scope === "project" ? projectMemoryPath(this.cwd) : USER_MEMORY_PATH;
    const target = canonicaliseSection(section) ?? classifySection(title, content);
    const stamp = new Date().toISOString().slice(0, 10);
    // Redact secrets before anything reaches disk — a credential the agent put
    // in a note would otherwise be replayed into every future session's prompt.
    const extra = this.opts?.redactPatterns;
    title = redactSecrets(title, extra);
    const body = redactSecrets(content.trim(), extra);
    // Serialize the read-parse-mutate-write on MEMORY.md so two concurrent
    // memory_write calls in one turn can't clobber each other's section edit
    // (same reasoning as withMemoryWriteLock in autoMemory).
    await withMemoryWriteLock(path, async () => {
      let existing = "";
      try {
        existing = await readFile(path, "utf-8");
      } catch {
        /* fresh */
      }
      const parsed = parseMemory(existing);
      // Keep MEMORY.md lean: long bodies live in progressive notes/;
      // the section only keeps a short blurb + pointer when spilling.
      const { blurb, spilled } = spillBlurb(body);
      const stored = spilled ? blurb : body;
      if (existing && normalizeMemoryText(existing).includes(normalizeMemoryText(stored))) {
        return;
      }
      const block = spilled
        ? `\n### ${title} (${stamp})\n\n${blurb}\n\n_Full note in progressive memory (\`~/.codepilot/memory/<hash>/notes/\`)._\n`
        : `\n### ${title} (${stamp})\n\n${body}\n`;
      parsed.sections[target] = `${(parsed.sections[target] || "").trimEnd()}\n${block}`;
      const newText = renderMemory(parsed);
      await mkdir(join(path, ".."), { recursive: true }).catch(() => undefined);
      await writeFile(path, newText, "utf-8");
    });

    const am = this.opts?.autoMemory;
    if (am !== false && am?.enabled !== false) {
      const resolved = resolveMemoryTopic({
        scope,
        section: section ?? target,
        title,
        content: body,
        ...(writeOpts?.topic !== undefined ? { topic: writeOpts.topic } : {}),
        ...(writeOpts?.category !== undefined ? { category: writeOpts.category } : {}),
      });
      await writeAdHocMemoryNote(
        this.cwd,
        {
          category: resolved.category,
          topic: resolved.topic,
          summary: title,
          body,
          source: path,
        },
        am,
      ).catch(() => undefined);
    }
    return path;
  }
}

/** Spill long MEMORY.md entries so the always-injected summary stays small. */
const MEMORY_BLURB_CHARS = 400;

function spillBlurb(body: string): { blurb: string; spilled: boolean } {
  if (body.length <= MEMORY_BLURB_CHARS) return { blurb: body, spilled: false };
  const cut = body.slice(0, MEMORY_BLURB_CHARS);
  const at = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(". "));
  const blurb = `${(at > 80 ? cut.slice(0, at + 1) : cut).trimEnd()}…`;
  return { blurb, spilled: true };
}

function canonicaliseSection(s: string | undefined): MemorySection | null {
  if (!s) return null;
  const target = MEMORY_SECTIONS.find((m) => m.toLowerCase() === s.toLowerCase());
  return target ?? null;
}

/** Render a parsed memory back to markdown. Stable, deterministic. */
export function renderMemory(parsed: ParsedMemory): string {
  const out: string[] = [];
  if (parsed.extras.length > 0) {
    for (const ex of parsed.extras) {
      if (ex.title === "_preamble") {
        out.push(ex.body);
        out.push("");
        continue;
      }
      out.push(`## ${ex.title}`, "", ex.body, "");
    }
  }
  for (const sec of MEMORY_SECTIONS) {
    const body = parsed.sections[sec];
    if (body && body.trim()) {
      out.push(`## ${sec}`, "", body.trim(), "");
    } else {
      out.push(`## ${sec}`, "", "_(none yet)_", "");
    }
  }
  return `${out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}

/** Summarise memory for system-prompt injection. Truncates intelligently. */
export function summariseMemory(contents: MemoryContents, maxChars = 4000): MemoryContents {
  const out: MemoryContents = {};
  for (const [k, v] of Object.entries(contents) as [keyof MemoryContents, string | undefined][]) {
    if (!v) continue;
    if (v.length <= maxChars) {
      out[k] = v;
      continue;
    }
    out[k] = summariseMemoryText(v, maxChars);
  }
  return out;
}

/**
 * Smart truncation: for files over a line threshold, keeps the head of each
 * section plus a leading excerpt, collapsing the tail with a marker. Falls back
 * to a flat prefix for unstructured files.
 */
export function summariseMemoryText(text: string, maxChars: number): string {
  const lines = text.split(/\r?\n/);
  // Threshold: if under 200 lines, use the simple prefix; otherwise section.
  if (lines.length <= 200) {
    return `${text.slice(0, maxChars)}\n\n[...truncated, ${text.length - maxChars} more chars]`;
  }
  const parsed = parseMemory(text);
  // For each canonical section, keep the first 20 non-empty lines.
  const summary: string[] = [];
  for (const sec of MEMORY_SECTIONS) {
    const body = parsed.sections[sec];
    if (!body || !body.trim()) continue;
    const sectionLines = body.split(/\r?\n/);
    const head: string[] = [];
    let count = 0;
    for (const l of sectionLines) {
      if (l.trim().length === 0 && count === 0) continue;
      head.push(l);
      if (l.trim().length > 0) count++;
      if (count >= 20) break;
    }
    summary.push(`## ${sec}\n${head.join("\n").trimEnd()}\n[...truncated, ${sectionLines.length - count} more lines]`);
  }
  if (summary.length === 0) {
    return `${text.slice(0, maxChars)}\n\n[...truncated, ${text.length - maxChars} more chars]`;
  }
  const joined = summary.join("\n\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars)}\n\n[...truncated ${joined.length - maxChars} chars]`;
}

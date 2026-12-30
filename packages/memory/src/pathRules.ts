/**
 * Path-scoped project rules: `<workspace>/.codepilot/rules/*.md` with optional
 * frontmatter `paths` glob list. A rule with no paths is always-on
 * (equivalent to the single-block instruction files); a rule with paths is
 * active only when the session has touched a matching file, so project
 * guidance scales with the workspace instead of crowding every prompt.
 *
 * Pull-on-demand tier: a rule with no paths but a frontmatter `description`
 * is never injected resident — the prompt carries only a compact index entry
 * (description + exact file path) and the model reads the rule file through
 * the ordinary read channel when a task matches the description. Guidance
 * the project itself declares situational stops taxing every prompt.
 *
 * Dependency-free: the path-glob matcher here implements the gitignore-ish
 * subset the frontmatter documents (`**` across segments, `*` within one
 * segment, `?` a single character) — the single-star matcher in permissions
 * matches shell tokens, where `*` legitimately crosses `/`, and must not be
 * reused for paths.
 */

import { projectTrust } from "@codepilot/trust/projectTrust.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { frontmatterLines, stripQuotes } from "@codepilot/contracts/frontmatter.js";

export interface PathRule {
  /** File name the rule was loaded from (audit/debugging surface). */
  file: string;
  /** Raw glob patterns from frontmatter; empty means always-on unless a
   * description tiers the rule as pull-on-demand. */
  paths: string[];
  /** Markdown body after the frontmatter fence. */
  body: string;
  /** Frontmatter `description` — present on a pathless rule, it tiers the
   * rule as pull-on-demand: the body stays out of the resident prompt and
   * the model reads the rule file when a task matches this description. */
  description?: string | undefined;
}

/** Segment-aware glob matching for relative paths. `*` and `?` never cross
 * `/`; `**` matches any number of whole segments (including zero, so
 * a globstar pattern covers files at any depth below the matched root). Anchored at both ends. */
export function pathGlobMatch(pattern: string, relPath: string): boolean {
  const pat = pattern.replace(/^\.\//, "");
  const value = relPath.replace(/^\.\//, "");
  let re = "^";
  let i = 0;
  while (i < pat.length) {
    const c = pat[i]!;
    if (c === "*") {
      if (pat[i + 1] === "*") {
        // Globstar: `**` as a full segment collapses with its trailing slash
        // so it can match zero directories; a bare trailing `**` eats the rest.
        const preceded = i === 0 || pat[i - 1] === "/";
        const followedBySlash = pat[i + 2] === "/";
        if (preceded && followedBySlash) {
          re += "(?:[^/]+/)*";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  re += "$";
  try {
    return new RegExp(re).test(value);
  } catch {
    return false;
  }
}

export class PathRuleParseError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    super(`${file}: ${message}`);
    this.name = "PathRuleParseError";
  }
}

/** YAML flow list that honours quoted commas. Returns null when the value is
 * not a closed `[...]` list. */
function parseQuotedFlowList(value: string): string[] | null {
  if (!value.startsWith("[") || !value.endsWith("]")) return null;
  const inner = value.slice(1, -1).trim();
  if (inner.length === 0) return [];
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else current += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === ",") {
      const item = current.trim();
      if (item.length > 0) items.push(item);
      current = "";
      continue;
    }
    current += c;
  }
  if (quote) return null;
  const last = current.trim();
  if (last.length > 0) items.push(last);
  return items;
}

function parsePathsFrontmatter(file: string, fmLines: readonly string[]): string[] {
  for (let i = 0; i < fmLines.length; i++) {
    const raw = fmLines[i]!;
    const match = /^paths\s*:\s*(.*)$/.exec(raw.trim());
    if (!match) continue;
    const value = match[1]!.trim();
    if (value.length === 0) {
      const items: string[] = [];
      for (let j = i + 1; j < fmLines.length; j++) {
        const next = fmLines[j]!;
        if (next.trim() === "") continue;
        const item = /^\s*-\s+(.+)$/.exec(next);
        if (!item) break;
        const glob = stripQuotes(item[1]!.trim());
        if (glob.length === 0) {
          throw new PathRuleParseError(file, "paths list contains an empty item");
        }
        items.push(glob);
      }
      if (items.length === 0) {
        throw new PathRuleParseError(file, "paths list is empty or unparseable");
      }
      return items;
    }
    if (value.startsWith("[")) {
      const flow = parseQuotedFlowList(value);
      if (!flow || flow.length === 0) {
        throw new PathRuleParseError(file, "paths flow list is unparseable");
      }
      return flow;
    }
    const single = stripQuotes(value);
    if (single.length === 0) {
      throw new PathRuleParseError(file, "paths value is empty");
    }
    return [single];
  }
  return [];
}

function parseRule(file: string, text: string): PathRule {
  const fmLines = frontmatterLines(text);
  if (!fmLines) return { file, paths: [], body: text.trim() };
  const paths = parsePathsFrontmatter(file, fmLines);
  let description: string | undefined;
  for (const line of fmLines) {
    const dm = /^description\s*:\s*(.+)$/.exec(line.trim());
    if (dm) {
      const value = stripQuotes(dm[1]!.trim());
      if (value) description = value;
    }
  }
  const body = text
    .split(/\r?\n/)
    .slice(fmLines.length + 2)
    .join("\n")
    .trim();
  return description === undefined ? { file, paths, body } : { file, paths, body, description };
}

export interface PathRuleLoad {
  rules: PathRule[];
  errors: string[];
}

const pathRuleCache = new Map<string, { signature: string; result: PathRuleLoad }>();
const PATH_RULE_CACHE_MAX = 64;

function pathRuleDirSignature(dir: string, entries: readonly string[]): string {
  const parts: string[] = [];
  for (const entry of entries) {
    try {
      const st = statSync(join(dir, entry));
      parts.push(`${entry}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
    } catch {
      parts.push(`${entry}:missing`);
    }
  }
  return parts.join("|");
}

/** Load every rule under `.codepilot/rules/`, sorted by file name so the
 * injected order is deterministic (byte-stable prompt assembly). Rules instruct
 * the agent, so an untrusted project has none. A `paths` parse failure skips
 * that file and records an error — it must never become an always-on rule. */
export function loadPathRulesDetailed(cwd: string, trusted = projectTrust(cwd).trusted): PathRuleLoad {
  if (!trusted) return { rules: [], errors: [] };
  const dir = join(cwd, ".codepilot", "rules");
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    pathRuleCache.delete(dir);
    return { rules: [], errors: [] };
  }
  const signature = pathRuleDirSignature(dir, entries);
  const cached = pathRuleCache.get(dir);
  if (cached && cached.signature === signature) return cached.result;
  const rules: PathRule[] = [];
  const errors: string[] = [];
  for (const entry of entries) {
    try {
      const text = readFileSync(join(dir, entry), "utf-8");
      const rule = parseRule(entry, text);
      if (rule.body.length > 0) rules.push(rule);
    } catch (err) {
      if (err instanceof PathRuleParseError) {
        errors.push(err.message);
      }
      /* unreadable files are skipped */
    }
  }
  const result: PathRuleLoad = { rules, errors };
  pathRuleCache.set(dir, { signature, result });
  if (pathRuleCache.size > PATH_RULE_CACHE_MAX) {
    const oldest = pathRuleCache.keys().next().value;
    if (oldest !== undefined) pathRuleCache.delete(oldest);
  }
  return result;
}

export function loadPathRules(cwd: string, trusted = projectTrust(cwd).trusted): PathRule[] {
  return loadPathRulesDetailed(cwd, trusted).rules;
}

/** Partition rules into those active for the touched-path set: always-on
 * rules are always active; path-scoped rules activate when at least one
 * touched path matches at least one of their globs. Paths are matched as
 * workspace-relative POSIX-style strings. */
export function partitionPathRules(
  rules: readonly PathRule[],
  touchedPaths: ReadonlySet<string>,
): { active: PathRule[]; dormant: PathRule[]; pullable: PathRule[] } {
  const active: PathRule[] = [];
  const dormant: PathRule[] = [];
  const pullable: PathRule[] = [];
  for (const rule of rules) {
    if (rule.paths.length === 0) {
      // Pull tier: a pathless rule with a description is never injected
      // resident — the prompt carries only its index entry. A pathless rule
      // without one stays always-on (no behavior change for existing files).
      (rule.description === undefined ? active : pullable).push(rule);
      continue;
    }
    let hit = false;
    for (const touched of touchedPaths) {
      if (rule.paths.some((pat) => pathGlobMatch(pat, touched))) {
        hit = true;
        break;
      }
    }
    (hit ? active : dormant).push(rule);
  }
  return { active, dormant, pullable };
}

/** Path-bearing argument keys across the tool catalog (`path` dominates,
 * `filePath` is the minority spelling). */
const PATH_ARG_KEYS = ["path", "filePath"] as const;

/** Extract touched-path candidates from one tool_use input object: the
 * string values of the catalog's path-bearing keys. Tool inputs are a trust
 * boundary (model-generated), so shape checks belong here. */
export function extractTouchedPaths(input: unknown): string[] {
  if (typeof input !== "object" || input === null) return [];
  const out: string[] = [];
  for (const key of PATH_ARG_KEYS) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) out.push(value);
  }
  return out;
}

/** Render the active rules for prompt injection: source file as a heading
 * so the model can cite (and the user can debug) where a rule came from. */
export function renderPathRules(rules: readonly PathRule[]): string {
  return rules.map((rule) => `## ${rule.file.replace(/\.md$/, "")}\n${rule.body}`).join("\n\n");
}

/** Render the pull-on-demand index: one compact line per rule carrying the
 * exact file path, so the model pulls the body through the ordinary read
 * channel — no dedicated retrieval surface. The phrasing is an instruction
 * (this block is prompt text), not documentation. */
export function renderPullableRulesIndex(rules: readonly PathRule[]): string {
  if (rules.length === 0) return "";
  const lines = rules.map((rule) => `- ${rule.file.replace(/\.md$/, "")} (.codepilot/rules/${rule.file}): ${rule.description ?? ""}`);
  return ["On-demand project rules — when the task matches a rule's description, read that rule file first and follow it:", ...lines].join("\n");
}

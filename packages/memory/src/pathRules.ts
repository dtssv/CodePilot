/**
 * Path-scoped project rules: `<workspace>/.codepilot/rules/*.md` with optional
 * frontmatter `paths` glob list. A rule with no paths is always-on
 * (equivalent to the single-block instruction files); a rule with paths is
 * active only when the session has touched a matching file, so project
 * guidance scales with the workspace instead of crowding every prompt.
 *
 * Dependency-free: the path-glob matcher here implements the gitignore-ish
 * subset the frontmatter documents (`**` across segments, `*` within one
 * segment, `?` a single character) — the single-star matcher in permissions
 * matches shell tokens, where `*` legitimately crosses `/`, and must not be
 * reused for paths.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { frontmatterLines, parseFlowList, stripQuotes } from "@codepilot/contracts/frontmatter.js";

export interface PathRule {
  /** File name the rule was loaded from (audit/debugging surface). */
  file: string;
  /** Raw glob patterns from frontmatter; empty means always-on. */
  paths: string[];
  /** Markdown body after the frontmatter fence. */
  body: string;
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

function parseRule(file: string, text: string): PathRule {
  const fmLines = frontmatterLines(text);
  if (!fmLines) return { file, paths: [], body: text.trim() };
  let paths: string[] = [];
  for (const line of fmLines) {
    const m = /^paths\s*:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const list = parseFlowList(m[1]!.trim());
    if (list) {
      paths = list;
    } else {
      const single = stripQuotes(m[1]!.trim());
      if (single) paths = [single];
    }
  }
  const body = text.split(/\r?\n/).slice(fmLines.length + 2).join("\n").trim();
  return { file, paths, body };
}

/** Load every rule under `.codepilot/rules/`, sorted by file name so the
 * injected order is deterministic (byte-stable prompt assembly). Unreadable
 * or malformed files are skipped — a broken rule file must never break a
 * session, matching the fail-soft posture of the rest of memory loading. */
export function loadPathRules(cwd: string): PathRule[] {
  const dir = join(cwd, ".codepilot", "rules");
  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
  const rules: PathRule[] = [];
  for (const entry of entries) {
    try {
      const text = readFileSync(join(dir, entry), "utf-8");
      const rule = parseRule(entry, text);
      if (rule.body.length > 0) rules.push(rule);
    } catch {
      /* malformed rules are skipped */
    }
  }
  return rules;
}

/** Partition rules into those active for the touched-path set: always-on
 * rules are always active; path-scoped rules activate when at least one
 * touched path matches at least one of their globs. Paths are matched as
 * workspace-relative POSIX-style strings. */
export function partitionPathRules(
  rules: readonly PathRule[],
  touchedPaths: ReadonlySet<string>,
): { active: PathRule[]; dormant: PathRule[] } {
  const active: PathRule[] = [];
  const dormant: PathRule[] = [];
  for (const rule of rules) {
    if (rule.paths.length === 0) {
      active.push(rule);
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
  return { active, dormant };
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
  return rules
    .map((rule) => `## ${rule.file.replace(/\.md$/, "")}\n${rule.body}`)
    .join("\n\n");
}

import { frontmatterLines, stripQuotes } from "./frontmatter.js";

// SKILL.md parsing: frontmatter keys + body separation. Pure text — no
// filesystem access. Recognised keys: name/description/when/tools/paths/
// user-invocable-only. Lists use YAML flow or repeated keys, no full YAML parser.

export class SkillParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillParseError";
  }
}

/** Parse a SKILL.md into frontmatter keys + body. Only `name`, `description`,
 * `when`, `tools`, `paths`, `user-invocable-only` are recognised; lists use YAML
 * flow `[a,b,c]` or repeated `- ` keys. No anchors/includes (no full YAML parser).
 * A present but unparseable `paths` list throws — it must not become always-on. */
export function parseSkillMd(text: string): {
  name?: string;
  description?: string;
  when?: string;
  tools?: string[];
  paths?: string[];
  userInvocableOnly?: boolean;
} {
  const out: {
    name?: string;
    description?: string;
    when?: string;
    tools?: string[];
    paths?: string[];
    userInvocableOnly?: boolean;
  } = {};
  const fmLines = frontmatterLines(text);
  if (!fmLines) return out;
  let currentKey: string | null = null;
  /** Active block scalar for description (`|` keep newlines, `>` fold). */
  let blockKind: "|" | ">" | null = null;
  const blockLines: string[] = [];
  const flushBlock = () => {
    if (!blockKind || currentKey !== "description") {
      blockKind = null;
      blockLines.length = 0;
      return;
    }
    if (blockKind === "|") {
      out.description = blockLines.join("\n").replace(/\s+$/, "");
    } else {
      out.description = blockLines.join(" ").replace(/\s+/g, " ").trim();
    }
    blockKind = null;
    blockLines.length = 0;
  };
  for (const raw of fmLines) {
    const line = raw.replace(/\s+$/, "");
    if (blockKind) {
      if (line.length === 0) {
        blockLines.push("");
        continue;
      }
      if (/^\s/.test(line)) {
        blockLines.push(line.replace(/^\s+/, ""));
        continue;
      }
      flushBlock();
      // fall through to parse this line as a new key
    }
    if (line.length === 0) continue;
    if (/^\s/.test(line) && currentKey) {
      // Continuation — list item under the current key.
      const trimmed = line.trim();
      if (currentKey === "tools" || currentKey === "paths") {
        if (trimmed.startsWith("- ")) {
          const item = stripQuotes(trimmed.slice(2).trim());
          if (currentKey === "tools") {
            out.tools = out.tools ?? [];
            out.tools.push(item);
          } else {
            if (item.length === 0) throw new SkillParseError("paths list contains an empty item");
            out.paths = out.paths ?? [];
            out.paths.push(item);
          }
        }
      }
      continue;
    }
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = (m[2] ?? "").trim();
    currentKey = key;
    if (key === "description" && (value === "|" || value === ">" || value === "|-" || value === ">-" || value === "|+" || value === ">+")) {
      blockKind = value.startsWith(">") ? ">" : "|";
      blockLines.length = 0;
      continue;
    }
    if (value.length === 0) {
      if (key === "paths") out.paths = out.paths ?? [];
      continue; // list starts on next line
    }
    if (key === "name") out.name = stripQuotes(value);
    else if (key === "description") out.description = stripQuotes(value);
    else if (key === "when") out.when = stripQuotes(value);
    else if (key === "user-invocable-only" || key === "disable-model-invocation") {
      // Both spellings mean the same thing: discover + user-loadable, but keep
      // it out of the model-facing <skills> catalog. Accepts true/yes/1.
      out.userInvocableOnly = /^(true|yes|1)$/i.test(stripQuotes(value));
    } else if (key === "tools") {
      // Either flow list `[a, b, c]` or a single bare value.
      const flow = value.match(/^\[(.*)\]$/);
      if (flow) {
        out.tools = flow[1]!
          .split(",")
          .map((s) => stripQuotes(s.trim()))
          .filter((s) => s.length > 0);
      } else {
        out.tools = [stripQuotes(value)];
      }
    } else if (key === "paths") {
      const flow = value.match(/^\[(.*)\]$/);
      if (flow) {
        const items = flow[1]!
          .split(",")
          .map((s) => stripQuotes(s.trim()))
          .filter((s) => s.length > 0);
        if (items.length === 0) throw new SkillParseError("paths flow list is empty or unparseable");
        out.paths = items;
      } else {
        const single = stripQuotes(value);
        if (single.length === 0) throw new SkillParseError("paths value is empty");
        out.paths = [single];
      }
    }
  }
  flushBlock();
  if (out.paths && out.paths.length === 0) {
    throw new SkillParseError("paths list is empty or unparseable");
  }
  return out;
}

// ---------------------------------------------------------------------------
// Discovery

export function stripFrontmatter(text: string): string {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || lines[0]?.trim() !== "---") return text;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      return lines
        .slice(i + 1)
        .join("\n")
        .replace(/^\s*\n/, "");
    }
  }
  return text;
}

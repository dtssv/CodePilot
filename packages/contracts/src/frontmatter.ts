// Minimal YAML-frontmatter mechanics shared by skill, command, and memory-rule
// parsing: fence extraction, quote stripping, flow-list parsing. No full YAML
// parser — the recognised grammar is deliberately a small, auditable subset.

/** Extract the frontmatter body lines, or null when the text does not open
 * with a `---` fence pair. Body separation is the caller's concern (they own
 * what the remainder means). */
export function frontmatterLines(text: string): string[] | null {
  const lines = text.split(/\r?\n/);
  if (lines.length === 0 || lines[0]?.trim() !== "---") return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  return lines.slice(1, end);
}

/** Strip one layer of matching surrounding quotes. */
export function stripQuotes(s: string): string {
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return s.slice(1, -1);
    }
  }
  return s;
}

/** Parse a YAML flow list `[a, b, c]` into items (quote-stripped), or null
 * when the value is not in flow form. */
export function parseFlowList(value: string): string[] | null {
  const flow = value.match(/^\[(.*)\]$/);
  if (!flow) return null;
  return flow[1]!
    .split(",")
    .map((s) => stripQuotes(s.trim()))
    .filter((s) => s.length > 0);
}

/** The key line shape both grammars share: `key: value` with a YAML-ish key. */
export function matchKeyLine(line: string): { key: string; value: string } | null {
  const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
  if (!m) return null;
  return { key: m[1]!.toLowerCase(), value: (m[2] ?? "").trim() };
}

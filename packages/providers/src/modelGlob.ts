/** Anchored glob matcher for model ids (`*` / `?` / `[abc]` / `[a-z]`,
 * case-insensitive). Provider prefixes (`openrouter/anthropic/…`) are tolerated
 * via a basename fallback after the last `/`. Pure — safe for browser bundles. */

/** Translate a glob into an anchored regex body. Character classes pass
 * through (`[3-9]`, `[!x]` → `[^x]`); everything else is escaped. A stray `[`
 * without a closing `]` is treated as a literal. */
function globToRegexBody(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      out += ".*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += ".";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        const body = pattern.slice(i + 1, close);
        out += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
        i = close + 1;
        continue;
      }
    }
    out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  return out;
}

export function modelGlobMatch(pattern: string, modelId: string): boolean {
  let rx: RegExp;
  try {
    rx = new RegExp(`^${globToRegexBody(pattern)}$`, "i");
  } catch {
    return false;
  }
  if (rx.test(modelId)) return true;
  const slash = modelId.lastIndexOf("/");
  return slash >= 0 && rx.test(modelId.slice(slash + 1));
}

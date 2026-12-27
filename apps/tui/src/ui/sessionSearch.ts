// Tiered session search for the picker. Tokens AND together; each token is
// scored by the best field it matches and tiers dominate fuzzy scores, so an
// exact hit anywhere beats a scattered subsequence. Query syntax: bare words
// are fuzzy-or-literal tokens, "quoted text" is a whitespace-normalized
// phrase, and a leading re: makes the rest one regular expression.

export interface SessionSearchTarget {
  id: string;
  title: string;
  cwd: string;
  /** Concatenated message text; empty until the corpus finishes loading. */
  corpus: string;
}

export interface ParsedSearchQuery {
  mode: "tokens" | "regex";
  tokens: { kind: "fuzzy" | "phrase"; value: string }[];
  regex: RegExp | null;
  /** Set when the regex fails to compile: nothing matches, and the picker
   * can surface the error instead of an empty list. */
  error?: string;
}

export function parseSearchQuery(query: string): ParsedSearchQuery {
  const trimmed = query.trim();
  if (!trimmed) return { mode: "tokens", tokens: [], regex: null };
  if (trimmed.startsWith("re:")) {
    const pattern = trimmed.slice(3);
    try {
      return { mode: "regex", tokens: [], regex: new RegExp(pattern, "i") };
    } catch (err) {
      return {
        mode: "regex",
        tokens: [],
        regex: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  const tokens: { kind: "fuzzy" | "phrase"; value: string }[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    if (m[1] !== undefined)
      tokens.push({
        kind: "phrase",
        value: m[1].toLowerCase().replace(/\s+/g, " ").trim(),
      });
    else tokens.push({ kind: "fuzzy", value: m[2]!.toLowerCase() });
  }
  return { mode: "tokens", tokens, regex: null };
}

/** Subsequence match: every query character appears in order. Score rewards
 * early, contiguous matches — lower is better. */
export function fuzzyMatch(query: string, field: string): { matches: boolean; score: number } {
  if (!query) return { matches: true, score: 0 };
  const f = field.toLowerCase();
  let qi = 0;
  let score = 0;
  let lastHit = -2;
  for (let fi = 0; fi < f.length && qi < query.length; fi++) {
    if (f[fi] === query[qi]) {
      score += fi - lastHit - 1; // gap penalty: scattered hits cost more
      lastHit = fi;
      qi++;
    }
  }
  if (qi < query.length) return { matches: false, score: 0 };
  // Prefer matches anchored near the start of the field.
  return { matches: true, score: score + (lastHit - query.length + 1) * 0.1 };
}

const TIER_TITLE = 0; // query text appears in the title
const TIER_TEXT = 1; // exact hit in id, message corpus, or cwd
const TIER_FUZZY = 2; // characters scattered across title or cwd
const TIER_WEIGHT = 1_000_000;

function tierScore(tier: number, score = 0): number {
  return tier * TIER_WEIGHT + score;
}

function normalizeWhitespaceLower(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

function matchLiteralToken(target: SessionSearchTarget, value: string): number | undefined {
  const title = target.title.toLowerCase();
  if (title.includes(value)) return tierScore(TIER_TITLE, title.indexOf(value));
  if (target.id.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
  if (target.corpus && target.corpus.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
  if (target.cwd.toLowerCase().includes(value)) return tierScore(TIER_TEXT);
  return undefined;
}

function matchFuzzyToken(target: SessionSearchTarget, value: string): number | undefined {
  const literal = matchLiteralToken(target, value);
  if (literal !== undefined) return literal;
  let best: number | undefined;
  for (const field of [target.title, target.cwd]) {
    const m = fuzzyMatch(value, field);
    if (m.matches && (best === undefined || m.score < best)) best = m.score;
  }
  return best === undefined ? undefined : tierScore(TIER_FUZZY, best);
}

function matchPhraseToken(target: SessionSearchTarget, phrase: string): number | undefined {
  const title = normalizeWhitespaceLower(target.title);
  if (title.includes(phrase)) return tierScore(TIER_TITLE, title.indexOf(phrase));
  if (target.id.toLowerCase().includes(phrase)) return tierScore(TIER_TEXT);
  if (target.corpus && normalizeWhitespaceLower(target.corpus).includes(phrase)) return tierScore(TIER_TEXT);
  if (normalizeWhitespaceLower(target.cwd).includes(phrase)) return tierScore(TIER_TEXT);
  return undefined;
}

/** Score one session against the parsed query: undefined when any token
 * fails (AND semantics), otherwise the summed score — lower is better. */
export function scoreSession(target: SessionSearchTarget, query: ParsedSearchQuery): number | undefined {
  if (query.error) return undefined;
  if (query.mode === "regex") {
    if (!query.regex) return undefined;
    const r = query.regex;
    if (r.test(target.title)) return tierScore(TIER_TITLE);
    if (r.test(target.id) || r.test(target.corpus) || r.test(target.cwd)) return tierScore(TIER_TEXT);
    return undefined;
  }
  let total = 0;
  for (const token of query.tokens) {
    const s = token.kind === "phrase" ? matchPhraseToken(target, token.value) : matchFuzzyToken(target, token.value);
    if (s === undefined) return undefined;
    total += s;
  }
  return total;
}

/** Filter and rank sessions for the picker. With an empty query the input
 * order is preserved verbatim (the caller's same-cwd/recency grouping);
 * with a query, matches sort by score. */
export function filterSessions<T extends SessionSearchTarget>(sessions: readonly T[], queryText: string): { sessions: T[]; error?: string } {
  const query = parseSearchQuery(queryText);
  if (query.mode === "tokens" && query.tokens.length === 0) return { sessions: [...sessions] };
  const scored: { s: T; score: number }[] = [];
  for (const s of sessions) {
    const score = scoreSession(s, query);
    if (score !== undefined) scored.push({ s, score });
  }
  scored.sort((a, b) => a.score - b.score);
  return {
    sessions: scored.map((x) => x.s),
    ...(query.error ? { error: query.error } : {}),
  };
}

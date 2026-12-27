// Secret redaction for tool results.
//
// Tool outputs are persisted to the session JSONL, spilled to artifacts,
// and (in older context windows) echoed back to the model. Any credential
// that lands in a tool result is therefore at risk of being replayed or
// leaked. This module applies a conservative pattern set — cloud keys,
// provider API keys, private-key blocks, bearer tokens, passwords inside
// connection strings — and replaces the secret material with a stable
// redaction marker that names the kind of secret without revealing it.
//
// False positives are acceptable (a redacted non-secret is a nuisance; a
// leaked real secret is a failure). Redaction is idempotent.

export type RedactionPattern =
  | {
      name: string;
      re: RegExp;
      /** Replacement; `$1` may reference a capture group to keep context. */
      replace: string;
      /** Optional predicate for vetoing a redaction; when true, the match passes
       * through untouched. Receives the full replacer context: capture groups, the
       * match offset, and the whole input text (patterns whose validity depends on
       * what precedes the match scan backward from `offset`). */
      skip?: ((match: string, groups: string[], offset: number, text: string) => boolean) | undefined;
      apply?: never | undefined;
    }
  | {
      name: string;
      /** Fully manual scanner for shapes a single forward regex pass cannot
       * express. A regex match consumed by the engine is gone even when a veto
       * leaves the text unchanged — so a shape whose validity depends on backward
       * context must scan manually, or a rejected candidate would swallow any
       * valid match overlapping its span. */
      apply: (text: string) => string;
      re?: never | undefined;
      replace?: never | undefined;
      skip?: never | undefined;
    };

const NON_SECRET_LITERAL_RE = /^(?:-?(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)|true|false|null|undefined|\[REDACTED(?::[^\]]+)?\])$/i;

/**
 * True when the characters immediately before `offset` form a URL scheme
 * (`[a-z][a-z0-9+.-]*`, case-insensitive). The url-password pattern anchors
 * its scan on the literal `://` for engine prefilter speed, so the scheme
 * cannot be part of the match and is validated here backward instead. The
 * leftmost-match semantics of the original leading atom mean the match
 * starts at the first ASCII letter of the maximal scheme-char run — so a run
 * is a valid scheme iff it is non-empty and contains at least one letter.
 */
function hasUrlSchemeBefore(text: string, offset: number): boolean {
  let i = offset - 1;
  let alpha = false;
  let sawChar = false;
  while (i >= 0) {
    const c = text.charCodeAt(i);
    const isAlpha = (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
    const isSchemeChar = isAlpha || (c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2e || c === 0x2d;
    if (!isSchemeChar) break;
    sawChar = true;
    if (isAlpha) alpha = true;
    i--;
  }
  return sawChar && alpha;
}

/** The JavaScript regex `\s` class, as a code-unit predicate. */
function isRegexWhitespace(c: number): boolean {
  return (
    (c >= 0x09 && c <= 0x0d) ||
    c === 0x20 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/**
 * Manual scan for `scheme://user:password@host` shapes, redacting only the
 * password run. Behaviorally identical to the single-regex shape
 * `/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s]+(@)/gi` — the forward parse is
 * backtracking-free because neither the user nor the password class overlaps
 * its terminator — but scanning positions are driven by `indexOf` on the
 * literal `://`, which the runtime accelerates natively; the regex's leading
 * case-insensitive letter class is too wide for any literal prefilter and
 * scans real tool output an order of magnitude slower. Rejected candidates
 * cost one step past the `://`, so a valid match overlapping the span is
 * still found — the exact property the regex engine's consume-on-match
 * semantics cannot provide.
 */
function redactUrlPasswords(text: string): string {
  let result = "";
  let copied = 0;
  let pos = 0;
  while (pos < text.length) {
    const idx = text.indexOf("://", pos);
    if (idx === -1) break;
    pos = idx + 1;
    if (!hasUrlSchemeBefore(text, idx)) continue;
    let i = idx + 3;
    const userStart = i;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x3a || c === 0x2f || c === 0x40 || isRegexWhitespace(c)) break;
      i++;
    }
    if (i === userStart || text.charCodeAt(i) !== 0x3a) continue;
    let j = i + 1;
    const passStart = j;
    while (j < text.length) {
      const c = text.charCodeAt(j);
      if (c === 0x40 || isRegexWhitespace(c)) break;
      j++;
    }
    if (j === passStart || text.charCodeAt(j) !== 0x40) continue;
    result += `${text.slice(copied, passStart)}[REDACTED:password]`;
    copied = j;
    pos = j + 1;
  }
  return result === "" ? text : result + text.slice(copied);
}

const PATTERNS: RedactionPattern[] = [
  // PEM private key blocks (any flavour).
  {
    name: "private-key",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
    replace: "[REDACTED:private-key]",
  },
  // AWS access key id.
  {
    name: "aws-access-key",
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: "[REDACTED:aws-access-key]",
  },
  // Provider tokens. Order matters: the specific shapes first, the catch-all
  // `api-key` pattern last — otherwise "sk-ant-..." would be tagged as a
  // generic api-key.
  {
    name: "anthropic-key",
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replace: "[REDACTED:anthropic-key]",
  },
  {
    name: "openai-key",
    re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: "[REDACTED:openai-key]",
  },
  // GitHub tokens (classic + fine-grained + OAuth + server-to-server).
  {
    name: "github-token",
    re: /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
    replace: "[REDACTED:github-token]",
  },
  // Slack tokens.
  {
    name: "slack-token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: "[REDACTED:slack-token]",
  },
  // CodePilot's own encrypted-at-rest secret blobs (`cpenc:v1:<base64>`) —
  // the ciphertext is useless without the broker key, but it is still secret
  // material and must not ride into transcripts (a truncation-safe shape:
  // the leading fragment alone matches even when the value is cut off).
  {
    name: "cpenc-blob",
    re: /\bcpenc:v\d+:[A-Za-z0-9+/=]{16,}/g,
    replace: "[REDACTED:cpenc]",
  },
  // Catch-all key-shaped token.
  {
    name: "api-key",
    re: /\b(sk|pk|key|api|token)-[A-Za-z0-9_-]{20,}\b/g,
    replace: "[REDACTED:api-key]",
  },
  // Bearer tokens in headers.
  {
    name: "bearer",
    re: /(authorization\s*[:=]\s*["']?bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
    replace: "$1[REDACTED:bearer]",
  },
  // Password inside a connection-string URL: scheme://user:password@host.
  // Manual scan — see redactUrlPasswords for why the regex shape cannot work.
  { name: "url-password", apply: redactUrlPasswords },
  // key=value secrets in env-style output.
  // Excludes plural `*_TOKENS` counters (e.g. MAX_TOKENS, TARGET_TOKENS),
  // numeric/boolean/null literals, and code/markdown delimiters (`;`, `,`, `` ` ``, `)`, `]`, `}`)
  // so source code constants like `STATIC_PREFIX_TARGET_TOKENS = 3500;` are never corrupted.
  {
    name: "env-secret",
    re: /\b([A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN(?!S\b)|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*(["']?)([^\s"'`;,)\]}]{4,})\2/g,
    replace: "$1=[REDACTED]",
    skip: (_m, groups) => NON_SECRET_LITERAL_RE.test(groups[2]!),
  },
  // JSON-style "password": "value".
  {
    name: "json-secret",
    re: /("(?:password|passwd|secret|token|api_key|apikey|private_key|access_key)"\s*:\s*")[^"]{4,}(")/gi,
    replace: "$1[REDACTED]$2",
  },
  // Python repr style {'password': 'value'} — a model probing config with
  // python prints dicts single-quoted, which the double-quoted shape above
  // deliberately cannot reach.
  {
    name: "pyrepr-secret",
    re: /('(?:password|passwd|secret|token|api_key|apikey|private_key|access_key)'\s*:\s*')[^']{4,}(')/gi,
    replace: "$1[REDACTED]$2",
  },
];

/**
 * Redact known secret shapes from a tool result string. The built-in {@link
 * PATTERNS} are the floor and always run; `extra` (deployment-configured
 * patterns, see {@link compileRedactionPatterns}) run AFTER them, so a
 * deployment can add its own secret shapes but can never weaken the floor.
 */
export function redactSecrets(text: string, extra?: readonly RedactionPattern[]): string {
  let out = text;
  const applyPattern = (pattern: RedactionPattern) => {
    if (pattern.apply) {
      out = pattern.apply(out);
      return;
    }
    const { re, replace, skip } = pattern;
    if (!skip) {
      out = out.replace(re, replace);
      return;
    }
    out = out.replace(re, (match, ...args) => {
      // args: [...capturedGroups, offset, wholeString]
      const groups = args.slice(0, -2) as string[];
      const offset = args[args.length - 2] as number;
      const text = args[args.length - 1] as string;
      if (skip(match, groups, offset, text)) return match;
      return replace.replace(/\$(\d+)/g, (_, n) => groups[Number(n) - 1] ?? "");
    });
  };
  for (const p of PATTERNS) {
    applyPattern(p);
  }
  if (extra) {
    for (const p of extra) {
      applyPattern(p);
    }
  }
  return out;
}

/** True when redaction changed the text (useful for tests/metrics). */
export function containsSecretShape(text: string, extra?: readonly RedactionPattern[]): boolean {
  return redactSecrets(text, extra) !== text;
}

/**
 * Compile deployment-configured redaction patterns (`redact.patterns` in
 * config) into runnable {@link RedactionPattern}s. Each entry has a
 * human-readable `name`, a string `regex`, optional extra `flags` (the global
 * flag is always forced so every occurrence is redacted), and an optional
 * `replace` (default `[REDACTED:<name>]`, matching the built-in markers). A
 * pattern that fails to compile is skipped — a bad user regex must not disable
 * the built-in floor or crash the loop.
 */
export function compileRedactionPatterns(
  specs:
    | ReadonlyArray<{
        name: string;
        regex: string;
        flags?: string | undefined;
        replace?: string | undefined;
      }>
    | undefined,
): RedactionPattern[] {
  if (!specs || specs.length === 0) return [];
  const out: RedactionPattern[] = [];
  for (const s of specs) {
    // Always global so every occurrence is redacted; dedupe if the caller
    // already asked for it. Other flags (i, m, s, u) are passed through.
    const flags = `g${(s.flags ?? "").replace(/g/g, "")}`;
    let re: RegExp;
    try {
      re = new RegExp(s.regex, flags);
    } catch {
      continue; // a malformed user pattern must not break redaction
    }
    out.push({
      name: s.name,
      re,
      replace: s.replace ?? `[REDACTED:${s.name}]`,
    });
  }
  return out;
}

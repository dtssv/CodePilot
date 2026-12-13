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
// leaked real secret is an incident). Redaction is idempotent.

export interface RedactionPattern {
  name: string;
  re: RegExp;
 /** Replacement; `$1` may reference a capture group to keep context. */
  replace: string;
 /** Optional predicate on captured value (group 3); when true, skip redacting. */
  skip?: (match: string, ...groups: string[]) => boolean;
}

const NON_SECRET_LITERAL_RE =
  /^(?:-?(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)|true|false|null|undefined|\[REDACTED(?::[^\]]+)?\])$/i;

const PATTERNS: RedactionPattern[] = [
 // PEM private key blocks (any flavour).
  {
    name: "private-key",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
    replace: "[REDACTED:private-key]",
  },
 // AWS access key id.
  { name: "aws-access-key", re: /\bAKIA[0-9A-Z]{16}\b/g, replace: "[REDACTED:aws-access-key]" },
 // Provider tokens. Order matters: the specific shapes first, the catch-all
 // `api-key` pattern last — otherwise "sk-ant-..." would be tagged as a
 // generic api-key.
  { name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, replace: "[REDACTED:anthropic-key]" },
  { name: "openai-key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g, replace: "[REDACTED:openai-key]" },
 // GitHub tokens (classic + fine-grained + OAuth + server-to-server).
  { name: "github-token", re: /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, replace: "[REDACTED:github-token]" },
 // Slack tokens.
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: "[REDACTED:slack-token]" },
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
  { name: "api-key", re: /\b(sk|pk|key|api|token)-[A-Za-z0-9_-]{20,}\b/g, replace: "[REDACTED:api-key]" },
 // Bearer tokens in headers.
  { name: "bearer", re: /(authorization\s*[:=]\s*["']?bearer\s+)[A-Za-z0-9._~+/=-]+/gi, replace: "$1[REDACTED:bearer]" },
 // Password inside a connection-string URL: scheme://user:password@host
  { name: "url-password", re: /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s]+(@)/gi, replace: "$1[REDACTED:password]$2" },
 // key=value secrets in env-style output.
 // Excludes plural `*_TOKENS` counters (e.g. MAX_TOKENS, TARGET_TOKENS),
 // numeric/boolean/null literals, and code/markdown delimiters (`;`, `,`, `` ` ``, `)`, `]`, `}`)
 // so source code constants like `STATIC_PREFIX_TARGET_TOKENS = 3500;` are never corrupted.
  {
    name: "env-secret",
    re: /\b([A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN(?!S\b)|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY)[A-Z0-9_]*)\s*=\s*(["']?)([^\s"'`;,)\]}]{4,})\2/g,
    replace: "$1=[REDACTED]",
    skip: (_m, _k, _q, val) => NON_SECRET_LITERAL_RE.test(val),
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
  const applyPattern = ({ re, replace, skip }: RedactionPattern) => {
    if (!skip) {
      out = out.replace(re, replace);
      return;
    }
    out = out.replace(re, (match, ...args) => {
      // args: [...capturedGroups, offset, wholeString]
      const groups = args.slice(0, -2) as string[];
      if (skip(match, ...groups)) return match;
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
  specs: ReadonlyArray<{ name: string; regex: string; flags?: string; replace?: string }> | undefined,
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
    out.push({ name: s.name, re, replace: s.replace ?? `[REDACTED:${s.name}]` });
  }
  return out;
}

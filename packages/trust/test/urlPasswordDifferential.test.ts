// Differential parity proof for the anchored url-password scanner. The scan
// is anchored on the literal `://` with the scheme validated backward in the
// skip hook; the reference here is a single-regex implementation of the same
// rule — simple enough to audit in one glance. Same input must produce the
// same output — byte for byte — or the security posture silently shifted.
import { describe, expect, test } from "vitest";
import { redactSecrets } from "../src/redact.js";

/** The single-regex oracle: the same redaction rule as the anchored scanner,
 * written as one replace pass so every case is auditable. The scanner exists
 * because a regex match consumed by the engine is gone even when a veto
 * leaves the text unchanged — the manual scan re-reads after a vetoed
 * candidate, and the fuzz below proves the two agree anyway. */
function referenceRedact(text: string): string {
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s]+(@)/gi,
    "$1[REDACTED:password]$2",
  );
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Alphabets chosen so no other builtin pattern can fire: no sk-/token-shaped
// fragments, no key=value shapes, no PEM markers.
const SCHEME_CHARS = "abcdefABCDEF019+.-";
const USER_CHARS = "uvwxyzUVWXYZ019_";
const PASS_CHARS = "uvwxyzUVWXYZ019_/%:";
const NOISE = "the quick brown fox\nline output !=<> ;,{}[]()\tplain text ";

function schemeRun(rand: () => number): string {
  const len = Math.floor(rand() * 8);
  let s = "";
  for (let i = 0; i < len; i++) s += SCHEME_CHARS[Math.floor(rand() * SCHEME_CHARS.length)];
  return s;
}
function userPart(rand: () => number): string {
  const len = 1 + Math.floor(rand() * 5);
  let s = "";
  for (let i = 0; i < len; i++) s += USER_CHARS[Math.floor(rand() * USER_CHARS.length)];
  return s;
}
function passPart(rand: () => number): string {
  const len = 1 + Math.floor(rand() * 6);
  let s = "";
  for (let i = 0; i < len; i++) s += PASS_CHARS[Math.floor(rand() * PASS_CHARS.length)];
  return s;
}

/** Adversarial url-ish fragment generator: sometimes well-formed, often
 * subtly broken — digit-led schemes, missing schemes, nested delimiters. */
function fragment(rand: () => number): string {
  const shape = rand();
  const scheme = schemeRun(rand);
  const user = userPart(rand);
  const pass = passPart(rand);
  if (shape < 0.35) return `${scheme}://${user}:${pass}@host`;
  if (shape < 0.5) return `${scheme}://${user}@host`; // no password colon
  if (shape < 0.6) return `://${user}:${pass}@host`; // empty scheme
  if (shape < 0.7) return `${scheme}://x://${user}:${pass}@host`; // nested delimiters
  if (shape < 0.8) return `pre=${scheme}://${user}:${pass}@host`; // non-scheme char boundary
  if (shape < 0.9) return `${scheme} ://${user}:${pass}@host`; // whitespace breaks the run
  return `${scheme}://${user}:${pass}@host and ${schemeRun(rand)}://${userPart(rand)}:${passPart(rand)}@h2`;
}

describe("url-password scanner — differential parity with the single-regex oracle", () => {
  test("seeded adversarial fuzz: 2000 cases byte-identical", () => {
    const rand = rng(20241201);
    let mismatches = 0;
    for (let i = 0; i < 2000; i++) {
      const parts: string[] = [];
      const nFrags = 1 + Math.floor(rand() * 3);
      for (let f = 0; f < nFrags; f++) {
        parts.push(fragment(rand));
        if (rand() < 0.7) parts.push(NOISE.slice(0, Math.floor(rand() * NOISE.length)));
      }
      const input = parts.join(" ");
      const expected = referenceRedact(input);
      const actual = redactSecrets(input);
      if (actual !== expected) {
        mismatches++;
        if (mismatches <= 3) {
          // eslint-disable-next-line no-console
          console.log("MISMATCH input:", JSON.stringify(input));
          // eslint-disable-next-line no-console
          console.log("  expected:", JSON.stringify(expected));
          // eslint-disable-next-line no-console
          console.log("  actual  :", JSON.stringify(actual));
        }
      }
    }
    expect(mismatches).toBe(0);
  });

  test("hand-picked edge cases", () => {
    const edges: Array<string> = [
      "http://user:pass@host",
      "HTTP://user:pass@host",
      "9http://user:pass@host", // digit-led run: original matches from first alpha
      "123://user:pass@host", // digit-only run: no scheme — untouched
      "x://u:p@h", // single-char scheme
      "a+b-c.d://u:p@h", // full scheme alphabet
      "://u:p@h", // no scheme at all
      " ://u:p@h", // no scheme after whitespace
      "=http://u:p@h", // boundary before scheme
      "http://u:p@h and ftp://u2:p2@h2", // two urls
      "http://u:p@h\nhttp://u:p@h", // adjacent lines
      "postgres://user:pass@host/db?ssl=true",
      "ssh://u:p@h", // known schemes
      "zz9://u:p@h9", // alpha-led digits inside run
      "a://u:p@h://w:q@h", // overlapping delimiter chains
    ];
    for (const input of edges) {
      expect(redactSecrets(input)).toBe(referenceRedact(input));
    }
  });

  test("the security lane still holds end-to-end", () => {
    const out = redactSecrets("connect postgres://admin:hunter2@db.internal:5432/prod");
    expect(out).toContain("[REDACTED:password]");
    expect(out).not.toContain("hunter2");
    expect(out).toContain("postgres://admin:"); // scheme and user survive
  });
});

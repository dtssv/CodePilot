// Differential parity proof for the bitmap-table heuristic tokenizer. The
// reference below is a branch-scan implementation of the same heuristic —
// one character class per branch, no lookup tables, simple enough to audit
// line by line — and the production bitmap scan must agree with it byte for
// byte on every input class, or context budgets silently shift across the
// fleet.
import { describe, expect, test } from "vitest";
import { heuristicTokens } from "../src/tokens.js";

/** The branch-scan oracle: the same classification decisions as the bitmap
 * scan, written as an explicit range cascade so every case is auditable. */
function referenceTokens(text: string): number {
  if (!text) return 0;
  if (text.trim().length === 0) return 0;
  let cjk = 0;
  let word = 0;
  let code = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code_ = text.charCodeAt(i);
    if (isCjkChar(code_)) {
      if (inWord) {
        word += 1;
        inWord = false;
      }
      cjk += 1;
      continue;
    }
    if (isWordChar(ch)) {
      if (!inWord) {
        word += 1;
        inWord = true;
      }
      continue;
    }
    if (inWord) inWord = false;
    if (isCodeChar(code_)) {
      code += 1;
    }
  }
  const est = cjk + word * 0.75 + code / 3;
  return Math.max(1, Math.ceil(est));
}

function isCjkChar(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x3040 && code <= 0x309f) ||
    (code >= 0x30a0 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x3000 && code <= 0x303f)
  );
}

function isWordChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f) {
    return true;
  }
  if ((c >= 0x0370 && c <= 0x03ff) || (c >= 0x0400 && c <= 0x04ff) || (c >= 0xc0 && c <= 0x024f)) {
    return true;
  }
  return false;
}

function isCodeChar(code: number): boolean {
  return "{}[]()<>:=;,.+-/*&|^!~?`'\"@#$\\".includes(String.fromCharCode(code));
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

describe("heuristicTokens bitmap — differential parity with the branch-scan oracle", () => {
  test("hand-picked edges: empty, whitespace-only, cjk boundary overlap, surrogates", () => {
    const edges = [
      "",
      " ",
      "   \n\t\r\v\f   ",
      // the full trim whitespace set, constructed explicitly
      [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]
        .map((c) => String.fromCharCode(c))
        .join(""),
      "hello",
      "hello world foo_bar x9",
      "{}[]()<>:=;,.+-/*&|^!~?`'\"@#$\\",
      "压缩与投影",
      "abc压缩def",
      "😀",
      "😀abc😀",
      "abc😀def ghi",
      "𪘀", // astral cjk — surrogate pair, neither half in any range
      "café naïve",
      "Ελληνικά Κириллица",
      "a",
      "{",
      "字",
      "混合 mixed {} content 123",
      "　", // ideographic space alone — whitespace AND cjk class
      "　a　",
      "x".repeat(700),
      "字".repeat(300),
      "{}".repeat(200),
    ];
    for (const input of edges) {
      expect(heuristicTokens(input)).toBe(referenceTokens(input));
    }
  });

  test("seeded fuzz across the full code-unit space: 800 cases agree exactly", () => {
    const rand = rng(987654);
    let mismatches = 0;
    for (let i = 0; i < 800; i++) {
      const len = Math.floor(rand() * 220);
      let s = "";
      for (let j = 0; j < len; j++) {
        const pick = rand();
        if (pick < 0.4) s += String.fromCharCode(0x20 + Math.floor(rand() * 0x5f));
        else if (pick < 0.6) s += String.fromCharCode(0x4e00 + Math.floor(rand() * 0x300));
        else if (pick < 0.75) s += String.fromCharCode(0x3000 + Math.floor(rand() * 0x100));
        else if (pick < 0.85)
          s += String.fromCharCode(0xd800 + Math.floor(rand() * 0x800)); // lone surrogates
        else s += String.fromCharCode(Math.floor(rand() * 0x10000));
      }
      if (heuristicTokens(s) !== referenceTokens(s)) {
        mismatches++;
        if (mismatches <= 3) {
          // eslint-disable-next-line no-console
          console.log("MISMATCH:", JSON.stringify(s.slice(0, 40)), heuristicTokens(s), referenceTokens(s));
        }
      }
    }
    expect(mismatches).toBe(0);
  });

  test("fuzz of realistic prose/code mixes", () => {
    const rand = rng(112233);
    const words = "the quick brown fox agent session tool result".split(" ");
    for (let i = 0; i < 200; i++) {
      const parts: string[] = [];
      for (let j = 0; j < 30; j++) {
        const r = rand();
        if (r < 0.5) parts.push(words[Math.floor(rand() * words.length)]!);
        else if (r < 0.7) parts.push(`fn(x${j}){return${j}}`);
        else if (r < 0.85) parts.push("压缩投影估计");
        else parts.push(" \n\t ");
      }
      const s = parts.join(" ");
      expect(heuristicTokens(s)).toBe(referenceTokens(s));
    }
  });
});

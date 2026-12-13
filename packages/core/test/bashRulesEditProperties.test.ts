// Property-based tests for bash rule normalization and edit_file's match
// engine — the second tier of adversarial-input parsers after shellParse.

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { normalizeBashPrimary, stripLeadingCd } from "@codepilot/permissions/bashRules.js";
import { applyEdit } from "@codepilot/tools/edit_file.js";
import { detectLineEnding, splitLinesWithEol } from "@codepilot/tools/editMatch.js";

const NOISE = ["cd /tmp", "cd ..", "cd ~/x", "echo hi", "echo 'done'"];
const REAL = ["ls -la", "rm -rf /tmp/x", "git status", "cat file.txt", "make all"];
const CONNECTOR = ["&&", ";", "\n", " && ", " ; "];

function joinNoise(prefixes: string[], real: string, connectors: string[]): string {
  let out = "";
  for (let i = 0; i < prefixes.length; i++) {
    out += prefixes[i] + (connectors[i % connectors.length] ?? "&&");
  }
  return out + real;
}

describe("bashRules properties", () => {
  it("normalization is idempotent", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...NOISE), { maxLength: 4 }),
        fc.constantFrom(...REAL),
        fc.array(fc.constantFrom(...CONNECTOR), { minLength: 4, maxLength: 4 }),
        (prefixes, real, connectors) => {
          const input = joinNoise(prefixes, real, connectors);
          const once = normalizeBashPrimary(input);
          expect(normalizeBashPrimary(once)).toBe(once);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("normalization never drops the real command tail", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...NOISE), { maxLength: 4 }),
        fc.constantFrom(...REAL),
        fc.array(fc.constantFrom(...CONNECTOR), { minLength: 4, maxLength: 4 }),
        (prefixes, real, connectors) => {
          const input = joinNoise(prefixes, real, connectors);
          const out = normalizeBashPrimary(input);
          expect(out).toContain(real.split(/\s/)[0]);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("normalize/strip never throw on adversarial noise", () => {
    fc.assert(
      fc.property(
        fc.stringOf(fc.constantFrom(..."cd &;|<>\"'`$()echo \n\txx/"), { maxLength: 100 }),
        (soup) => {
          normalizeBashPrimary(soup);
          stripLeadingCd(soup);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("a cd inside a non-noise command's quotes is never stripped", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("cd /tmp", "cd .."),
        fc.constantFrom(...REAL),
        (noise, real) => {
          // git is not a noise prefix, so nothing here may be stripped — the
          // cd text is payload inside quotes, not navigation.
          const input = `git commit -m "${noise}" && ${real}`;
          const out = normalizeBashPrimary(input);
          expect(out).toBe(input);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("edit_file properties", () => {
  const lineAlphabet = fc.stringOf(fc.constantFrom(..."abcdefg \txyz123"), { maxLength: 20 });
  const textArb = fc.array(lineAlphabet, { minLength: 0, maxLength: 30 }).map((ls) => ls.join("\n"));

  it("line-ending split/join round-trips exactly", () => {
    fc.assert(
      fc.property(textArb, fc.constantFrom("\n", "\r\n"), (text, eol) => {
        const normalized = eol === "\n" ? text : text.replace(/\n/g, eol);
        const lines = splitLinesWithEol(normalized);
        const rejoined = lines.map((l) => l.body + l.eol).join("");
        expect(rejoined).toBe(normalized);
      }),
      { numRuns: 300 },
    );
  });

  it("exact-match edits apply exactly once — the second application must fail", () => {
    fc.assert(
      fc.property(
        fc.array(lineAlphabet, { minLength: 3, maxLength: 20 }),
        fc.integer({ min: 1, max: 19 }),
        (lines, victimRaw) => {
          const victim = victimRaw % lines.length;
          const oldText = lines[victim]!;
          if (oldText.length === 0) return;
          // Unique victim: dupe lines would make single replacement ambiguous
          // by design; uniqueness is the exact-match precondition.
          if (lines.filter((l) => l === oldText).length !== 1) return;
          // Exact match is substring semantics: the search string must occur
          // exactly once in the whole document, not just as a unique line.
          if (lines.join("\n").split(oldText).length !== 2) return;
          // Whitespace-only searches legitimately hit the whitespace-collapsing
          // fallback on the second application (newlines are whitespace too),
          // so the once-only invariant only holds for searches with non-whitespace.
          if (!/\S/.test(oldText)) return;
          // Trailing whitespace is an evaporable distinction: the
          // trailing-whitespace fallback normalizes it away on both sides, so
          // a second application legitimately re-matches a remaining lookalike
          // line — forgiving strategies never promised once-only semantics
          // for searches whose only precision is trailing whitespace.
          if (oldText !== oldText.trimEnd()) return;
          const content = lines.join("\n");
          const first = applyEdit(content, { search: oldText, replace: "REPLACED" });
          expect(first.ok).toBe(true);
          if (first.ok) {
            const second = applyEdit(first.message, { search: oldText, replace: "AGAIN" });
            expect(second.ok).toBe(false);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("applyEdit never throws on arbitrary content/search pairs", () => {
    fc.assert(
      fc.property(textArb, fc.string({ maxLength: 40 }), fc.string({ maxLength: 20 }), (content, oldText, newText) => {
        if (oldText.length === 0 || oldText === newText) return;
        const r = applyEdit(content, { search: oldText, replace: newText });
        expect(typeof r.ok).toBe("boolean");
      }),
      { numRuns: 500 },
    );
  });

  it("detectLineEnding follows the majority line ending", () => {
    fc.assert(
      fc.property(textArb, (text) => {
        if (!text.includes("\n")) return;
        const crlf = text.replace(/\n/g, "\r\n");
        expect(detectLineEnding(crlf)).toBe("\r\n");
        if (!text.includes("\r")) {
          expect(detectLineEnding(text)).toBe("\n");
        }
      }),
      { numRuns: 200 },
    );
  });
});

// Property-based tests for the permission-critical shell parser. Example
// tests pin known cases; these generators hunt the unknown ones — the parser
// is the boundary every bash permission decision trusts, so its failure
// modes must be total, closed, and monotone.

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { parseShell } from "@codepilot/sandbox/shellParse.js";
import { isReadOnlyCommand, parseCommand } from "@codepilot/permissions/commandSafety.js";

const PROGRAMS = ["ls", "rm", "cat", "echo", "sudo", "env", "bash", "sh", "xargs", "git", "find", "curl"];
const OPERATORS = [";", "|", "&&", "||", "&", "\n"];
const QUOTES = ["'", '"', "\\"];

/** A word-ish fragment: a program, flag, path, or quoted blob. */
const fragment = fc.oneof(
  fc.constantFrom(...PROGRAMS),
  fc.constantFrom("-rf", "-l", "-c", "-i", "--recursive"),
  fc.constantFrom("/tmp/x", "file.txt", "~/.ssh/id_rsa", "/", "."),
  fc.constantFrom("'", '"', "\\", "`", "$(", ")"),
  fc.stringOf(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz_-"), { maxLength: 6 }),
);

/** Structured command lines assembled from tokens with separators. */
const commandLine = fc
  .array(fc.oneof(fragment, fc.constantFrom(...OPERATORS)), { minLength: 1, maxLength: 14 })
  .map((parts) => parts.join(" "));

/** Adversarial byte soup: quoting/escape/substitution characters dominate. */
const adversarialSoup = fc.stringOf(
  fc.constantFrom(..."'\"`$(){}\\;|&<> \n\techo rmsudo"),
  { minLength: 0, maxLength: 80 },
);

/** Build an invocation of `program` wrapped in nested sudo/env/bash -c layers. */
function wrapInvocation(program: string, args: string, depth: number): string {
  let inner = `${program} ${args}`.trim();
  for (let i = 0; i < depth; i++) {
    const layer = i % 3;
    if (layer === 0) inner = `sudo ${inner}`;
    else if (layer === 1) inner = `env ${inner}`;
    else inner = `bash -c '${inner.replace(/'/g, "'\\''")}'`;
  }
  return inner;
}

describe("shellParse properties", () => {
  it("never throws and never hangs on arbitrary adversarial input", () => {
    fc.assert(
      fc.property(adversarialSoup, commandLine, (soup, line) => {
        for (const input of [soup, line]) {
          const parsed = parseShell(input);
          expect(Array.isArray(parsed.commands)).toBe(true);
          expect(Array.isArray(parsed.segments)).toBe(true);
          expect(typeof parsed.opaque).toBe("boolean");
        }
      }),
      { numRuns: 500 },
    );
  });

  it("unbalanced quoting is always opaque (fail-closed)", () => {
    // Fragments here carry no quote characters of their own, so the trailing
    // quote is genuinely unbalanced (a quote inside the prefix could close it).
    const plainFragment = fc.oneof(
      fc.constantFrom(...PROGRAMS),
      fc.constantFrom("-rf", "-l", "/tmp/x", "file.txt"),
    );
    fc.assert(
      fc.property(
        fc.array(plainFragment, { minLength: 1, maxLength: 10 }),
        fc.constantFrom("'", '"', "`"),
        (parts, quote) => {
          const input = parts.join(" ") + ` ${quote}`;
          const parsed = parseShell(input);
          expect(parsed.opaque).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("command substitution contents are never invisible: nested commands surface or the parse is opaque", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROGRAMS),
        fc.constantFrom("/tmp/x", "file.txt", "."),
        fc.constantFrom("$(", "`"),
        fc.boolean(),
        (program, target, op, suffixCmd) => {
          const close = op === "$(" ? ")" : "`";
          const input = `echo ${op}${program} ${target}${close}${suffixCmd ? "; ls" : ""}`;
          const parsed = parseShell(input);
          const sawInner = parsed.commands.some((c) => c.split(/\s/)[0] === program || c.includes(program));
          expect(parsed.opaque || sawInner).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("wrapper nesting can never launder a command: sudo/env/bash -c layers preserve visibility", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("rm", "cat", "curl"),
        fc.constantFrom("/tmp/x", "~/.ssh/id_rsa", "file.txt"),
        fc.integer({ min: 0, max: 4 }),
        (program, target, depth) => {
          const input = wrapInvocation(program, target, depth);
          const parsed = parseShell(input);
          const saw = parsed.commands.some((c) => c.includes(program));
          expect(parsed.opaque || saw).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("read-only classification is closed under concatenation with a writer: adding rm never stays read-only", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ls", "ls -la", "pwd", "echo hi", "git status", "cat file.txt"),
        fc.constantFrom("rm -rf /tmp/x", "rm file.txt", "mv a b", "tee out.txt"),
        fc.constantFrom(";", "&&", "|", "\n"),
        (readOnly, writer, op) => {
          const input = `${readOnly} ${op} ${writer}`;
          expect(isReadOnlyCommand(input)).toBe(false);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("quoting a program name does not hide it from the command list", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("rm", "cat", "git"),
        fc.constantFrom("'", '"'),
        fc.constantFrom("-rf /tmp/x", "file.txt", ""),
        (program, quote, args) => {
          const input = `${quote}${program}${quote} ${args}`.trim();
          const parsed = parseShell(input);
          const saw = parsed.commands.some((c) => c.includes(program));
          expect(parsed.opaque || saw).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("parseCommand agrees: permission parsing inherits the same totality", () => {
    fc.assert(
      fc.property(adversarialSoup, (soup) => {
        const parsed = parseCommand(soup);
        expect(typeof parsed.opaque).toBe("boolean");
      }),
      { numRuns: 300 },
    );
  });
});

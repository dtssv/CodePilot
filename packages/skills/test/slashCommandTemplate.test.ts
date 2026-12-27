// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
// Template substitution matrix for markdown commands: positional args,
// defaults, slices, shell-like quoting of arguments.

import { describe, expect, it } from "vitest";
import { interpolateTemplate, splitShellWords } from "@codepilot/skills/slashCommands.js";

function render(template: string, args: string): string {
  return interpolateTemplate(template, args.trim(), splitShellWords(args.trim()));
}

describe("splitShellWords", () => {
  it("splits unquoted words on whitespace", () => {
    expect(splitShellWords("a b  c")).toEqual(["a", "b", "c"]);
  });

  it("keeps a double-quoted phrase as one word", () => {
    expect(splitShellWords('"API compatibility" x')).toEqual(["API compatibility", "x"]);
  });

  it("single quotes group equally", () => {
    expect(splitShellWords("'a b' c")).toEqual(["a b", "c"]);
  });

  it("apostrophes inside words stay text", () => {
    expect(splitShellWords("doesn't matter")).toEqual(["doesn't", "matter"]);
  });

  it("backslash escapes the same quote inside a quoted section", () => {
    expect(splitShellWords('"the \\"fast\\" path"')).toEqual(['the "fast" path']);
  });

  it("keeps an unmatched quote as literal text", () => {
    expect(splitShellWords('"unclosed x')).toEqual(['"unclosed', "x"]);
  });

  it("concatenates trailing text onto a closed quote", () => {
    expect(splitShellWords('"ab"cd e')).toEqual(["abcd", "e"]);
  });
});

describe("interpolateTemplate substitution matrix", () => {
  it("$N positional arguments", () => {
    expect(render("focus on $1 then $2", "alpha beta")).toBe("focus on alpha then beta");
    expect(render("missing $3 end", "alpha")).toBe("missing  end");
  });

  it("$@ and $ARGUMENTS give the whole argument string", () => {
    expect(render("all: $@", "a b c")).toBe("all: a b c");
    expect(render("all: $ARGUMENTS", "a b c")).toBe("all: a b c");
  });

  it("${1:-default} falls back when the position is absent", () => {
    expect(render("use ${1:-correctness} now", "")).toBe("use correctness now");
    expect(render("use ${1:-correctness} now", "security")).toBe("use security now");
  });

  it("${@:-default} falls back when no arguments at all", () => {
    expect(render("scope ${@:-everything}", "")).toBe("scope everything");
    expect(render("scope ${@:-everything}", "x y")).toBe("scope x y");
  });

  it("${@:N} slices arguments from position N", () => {
    expect(render("rest ${@:2}", "a b c d")).toBe("rest b c d");
  });

  it("${@:N:L} takes L arguments from position N", () => {
    expect(render("mid ${@:2:2} end", "a b c d")).toBe("mid b c end");
    expect(render("mid ${@:3:5} end", "a b")).toBe("mid  end");
  });

  it("quoted arguments flow into positional substitution as one word", () => {
    expect(render("check $1", '"API compatibility" extra')).toBe("check API compatibility");
  });

  it("unknown brace forms stay literal", () => {
    expect(render("literal ${unknown} end", "x")).toBe("literal ${unknown} end");
  });

  it("$$ stays a literal dollar", () => {
    expect(render("cost $$5", "")).toBe("cost $5");
  });
});

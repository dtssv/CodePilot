// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
// Guard corpus for shell-analysis evasion classes: word-assembly
// divergence from real bash, dynamic execution that must turn opaque, and
// wrapper penetration. Each case pairs the input with the commands real bash
// would run — a missing program or a confidently wrong tokenisation is a
// permission bypass, so these stay pinned.

import { beforeAll, describe, expect, it } from "vitest";
import { parseShell } from "@codepilot/sandbox/shellParse.js";
import { shellAstReady } from "@codepilot/sandbox/shellAstRuntime.js";

beforeAll(async () => {
  await shellAstReady;
});

function programs(input: string): string[] {
  return parseShell(input).commands.map((c) => c.split(/\s/)[0]!);
}

function expectVisible(input: string, progs: string[]): void {
  const got = programs(input);
  for (const p of progs) {
    expect(got, `${JSON.stringify(input)} must surface ${p}`).toContain(p);
  }
}

describe("word assembly matches bash tokenisation", () => {
  it("line continuation inside a word joins it", () => {
    expectVisible("r\\\nm x", ["rm"]);
    expectVisible("rm \\\n  -rf /", ["rm"]);
  });

  it("concatenated quoting assembles the program name", () => {
    expectVisible("r\\m -rf /x", ["rm"]);
    expectVisible("r'm' -rf /x", ["rm"]);
    expectVisible('r"m" -rf /x', ["rm"]);
  });

  it("ANSI-C quoting decodes escapes, including hex-assembled bytes", () => {
    expectVisible("r$'m' x", ["rm"]);
    expectVisible("$'\\x72\\x6d' x", ["rm"]);
    expectVisible("$'\\x72'$'\\x6d' -rf /x", ["rm"]);
    expectVisible("$'\\162\\155' x", ["rm"]); // octal rm
  });
});

describe("dynamic execution turns opaque instead of confident-wrong", () => {
  it("expansion in program position is opaque", () => {
    expect(parseShell("${c} -rf /").opaque).toBe(true);
    expect(parseShell("$shell x").opaque).toBe(true);
    expect(parseShell("rm${IFS}-rf${IFS}/").opaque).toBe(true);
  });

  it("a shell reading commands from stdin is opaque", () => {
    expect(parseShell("bash <<< 'rm x'").opaque).toBe(true);
    expect(parseShell("echo 'rm x' | sh").opaque).toBe(true);
    expect(parseShell("sh < script.sh").opaque).toBe(true);
    expect(parseShell("bash -s < x").opaque).toBe(true);
    expect(parseShell("sudo bash <<< 'rm x'").opaque).toBe(true);
    expect(parseShell("/bin/bash <<< 'rm x'").opaque).toBe(true);
  });

  it("stdin redirects are data when the shell runs a visible script or -c payload", () => {
    expect(parseShell("bash script.sh < input").opaque).toBe(false);
    const r = parseShell("bash -c 'rm x' < input");
    expect(r.opaque).toBe(false);
    expect(r.commands.some((c) => c.split(/\s/)[0] === "rm")).toBe(true);
  });

  it("pipes into non-shell programs stay transparent", () => {
    const r = parseShell("echo hi | cat");
    expect(r.opaque).toBe(false);
    expectVisible("echo hi | cat", ["echo", "cat"]);
  });
});

describe("wrapper penetration", () => {
  it("coproc does not hide its command", () => {
    expectVisible("coproc rm x", ["rm"]);
  });

  it("exec-style prefixes penetrate to the real program", () => {
    for (const w of ["command", "nice -n 5", "nohup", "timeout 5", "stdbuf -o0", "exec"]) {
      expectVisible(`${w} rm x`, ["rm"]);
    }
  });
});

describe("everyday commands unaffected", () => {
  it("common shapes stay transparent and precise", () => {
    const cases: Array<[string, string[]]> = [
      ["git status && git diff", ["git"]],
      ["rm -rf /tmp/x | cat && echo done", ["rm", "cat", "echo"]],
      ["FOO=bar rm x", ["rm"]],
      ["echo $x", ["echo"]],
      ["cat file.txt > out.txt", ["cat"]],
    ];
    for (const [input, progs] of cases) expectVisible(input, progs);
  });

  it("comments do not leak commands", () => {
    const r = parseShell("echo ok # rm -rf /");
    expect(r.commands.some((c) => c.split(/\s/)[0] === "rm")).toBe(false);
  });
});

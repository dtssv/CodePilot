// Output channel framing: providers join adjacent text with a newline or
// nothing, so bare concatenation of channels would be ambiguity by
// construction. stderr is diagnostic noise and is always framed; stdout and
// the return value are framed only when both are populated.

import { describe, it, expect } from "vitest";
import { codeModeTool } from "@codepilot/subagent/code_mode.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox({ mode: "workspace-write", fallback: "allow-unsandboxed" }, cwd),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
  };
}

async function run(code: string): Promise<string> {
  const ctx = makeCtx(mkdtempSync(join(realTmpdir(), "cmf-")));
  const r = await codeModeTool.execute({ code }, ctx);
  return r.content;
}

describe("code_mode output channel framing", () => {
  it("stdout alone stays bare — the common case carries no noise", async () => {
    expect(await run('console.log("hello")')).toBe("hello");
  });

  it("the return value alone stays bare", async () => {
    expect(await run('return "answer";')).toBe("answer");
  });

  it("stdout and the return value are both framed when populated together", async () => {
    const out = await run('console.log("printed"); return "answer";');
    expect(out).toBe("<stdout>\nprinted\n</stdout>\n<result>\nanswer\n</result>");
  });

  it("stderr is framed even alongside bare stdout", async () => {
    const out = await run('console.log("out-line"); console.error("err-line");');
    expect(out).toBe("out-line\n<stderr>\nerr-line\n</stderr>");
  });

  it("stderr alone is framed — never readable as script output", async () => {
    expect(await run('console.error("just noise")')).toBe("<stderr>\njust noise\n</stderr>");
  });

  it("all three channels frame in stdout, stderr, result order", async () => {
    const out = await run('console.log("o"); console.error("e"); return "r";');
    expect(out).toBe(
      "<stdout>\no\n</stdout>\n<stderr>\ne\n</stderr>\n<result>\nr\n</result>",
    );
  });

  it("a thrown error keeps its Error: prefix after whatever output exists", async () => {
    const out = await run('console.log("before"); throw new Error("boom");');
    expect(out).toContain("before");
    expect(out).toContain("Error: boom");
  });
});

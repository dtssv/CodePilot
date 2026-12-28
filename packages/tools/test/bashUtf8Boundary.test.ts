// Byte-capped output must never manufacture mojibake: caps that land inside
// a multi-byte UTF-8 character move to the character boundary, sequences
// split across write chunks reassemble, and partial characters at the
// omission junction belong to the omitted span.

import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { bashTool } from "../src/bash.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function makeCtx(cwd: string): ToolContext {
  return { cwd, sandbox: resolveSandbox({ mode: "off" }, cwd) } as unknown as ToolContext;
}

describe("bash output UTF-8 boundary safety", () => {
  it("large mixed-width output truncates without replacement characters", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "u8-"));
    // Mixed widths (1/2/3/4-byte characters) in an irregular pattern: any
    // byte cut position lands inside some character with near certainty.
    const unit = "aé日🎉";
    const perLine = unit.repeat(25); // 25*(1+2+3+4) = 250 bytes per line
    const lines = 400; // ~100KB — beyond every output cap
    const script = `node -e "process.stdout.write(('${perLine}\\n').repeat(${lines}))"`;
    const r = await bashTool.execute({ command: script, timeout: 30_000 }, makeCtx(cwd));
    expect(r.isError).not.toBe(true);
    // No manufactured mojibake anywhere in the visible output.
    expect(r.content).not.toContain("\uFFFD");
    // Content survived the caps — the newest output is what a tail keeps.
    expect(r.content).toContain("🎉");
  }, 30_000);

  it("small multibyte output round-trips byte-exactly", async () => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "u8-"));
    const r = await bashTool.execute(
      {
        command: `node -e "process.stdout.write('héllo 日🎉 world\\n')"`,
        timeout: 10_000,
      },
      makeCtx(cwd),
    );
    expect(r.content).toContain("héllo 日🎉 world");
    expect(r.content).not.toContain("\uFFFD");
  }, 15_000);
});

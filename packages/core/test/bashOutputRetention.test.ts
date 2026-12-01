import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bashTool } from "../src/tools/index.js";
import { resolveSandbox } from "../src/sandbox/sandbox.js";
import type { ToolContext } from "../src/tools/types.js";

describe("bash output retention", () => {
  it("keeps the head and tail of long interleaved output", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-bash-retention-"));
    let artifactBody = "";
    const ctx: ToolContext = {
      cwd,
      artifact: async (blob) => {
        artifactBody = String(blob);
        return "art_x";
      },
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, cwd),
    };
    const script = 'process.stdout.write("HEAD_MARKER\\n"+"x".repeat(60000)+"\\nTAIL_MARKER\\n")';
    const res = await bashTool.execute(
      { command: `${JSON.stringify(process.execPath)} -e '${script}'`, timeout: 10_000 },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("HEAD_MARKER");
    expect(res.content).toContain("TAIL_MARKER");
    expect(res.content).toContain("chars omitted");
    expect(artifactBody).toContain("bytes omitted");
    expect(artifactBody).toContain("HEAD_MARKER");
    expect(artifactBody).toContain("TAIL_MARKER");
  }, 15_000);
});

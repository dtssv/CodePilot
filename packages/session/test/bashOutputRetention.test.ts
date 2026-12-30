import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bashTool } from "../src/tools/index.js";
import { getJob } from "@codepilot/tools/bashJobs.js";
import { readJobLog } from "@codepilot/tools/bashJobLogs.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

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
    const scriptFile = join(cwd, "retention.cjs");
    writeFileSync(scriptFile, 'process.stdout.write("HEAD_MARKER\\n"+"x".repeat(60000)+"\\nTAIL_MARKER\\n");\n', "utf-8");
    const res = await bashTool.execute(
      {
        command: "node retention.cjs",
        timeout: 10_000,
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("HEAD_MARKER");
    expect(res.content).toContain("TAIL_MARKER");
    expect(res.content).toContain("chars omitted");
    // Inline view stays tail-weighted and bounded so noisy builds do not grow context.
    expect(res.content.length).toBeLessThan(4_200);
    expect(artifactBody).not.toContain("bytes omitted");
    expect(artifactBody).toContain("HEAD_MARKER");
    expect(artifactBody).toContain("TAIL_MARKER");
    expect(artifactBody).toContain("x".repeat(60000));
  }, 15_000);

  it("retains output from jobs that exit immediately after backgrounding", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-bash-fast-job-"));
    const ctx: ToolContext = {
      cwd,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, cwd),
    };

    await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const marker = `fast-exit-marker-${i}`;
        const res = await bashTool.execute({ command: `echo ${marker}`, run_in_background: true }, ctx);
        const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
        expect(id).toBeTruthy();
        const job = await getJob(cwd, id!);
        expect(job).toBeTruthy();
        if (job?.logFlushed) await job.logFlushed;
        expect(await readJobLog(cwd, id!, 5)).toContain(marker);
      }),
    );
  }, 15_000);
});

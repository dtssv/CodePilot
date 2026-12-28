// Foreground bash wall-clock timeout adopts the still-running process into
// bashJobs instead of killing it.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bashTool, bashKillTool, bashOutputTool } from "../src/tools/index.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { onJobCompletion } from "@codepilot/tools/bashJobs.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("bash foreground timeout ceiling", () => {
  it("accepts a timeout above 10 minutes and caps the wait at 10 minutes", () => {
    const parsed = bashTool.inputSchema.safeParse({
      command: "echo hi",
      timeout: 900_000,
    });
    expect(parsed.success).toBe(true);
    expect(typeof bashTool.timeoutMs).toBe("function");
    const budget = bashTool.timeoutMs as (input: { command: string; timeout?: number }) => number;
    expect(budget({ command: "echo hi", timeout: 900_000 })).toBe(630_000);
    expect(budget({ command: "echo hi", timeout: 5_000 })).toBe(35_000);
  });

  it("still rejects a non-positive timeout", () => {
    expect(bashTool.inputSchema.safeParse({ command: "echo hi", timeout: 0 }).success).toBe(false);
  });
});

describe("bash foreground timeout → background adopt", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-bash-to-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function ctx(): ToolContext {
    return {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, dir),
    };
  }

  it("runs a command whose requested timeout is above the foreground cap", async () => {
    const parsed = bashTool.inputSchema.parse({
      command: "echo capped",
      timeout: 900_000,
    });
    const res = await bashTool.execute(parsed, ctx());
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("capped");
    expect(res.content).not.toContain("continued as background job");
  });

  it("detaches a long command as a background job and keeps isError false", async () => {
    const completions: string[] = [];
    const unsub = onJobCompletion(dir, (meta) => completions.push(meta.id));
    writeFileSync(join(dir, "detach.cjs"), 'console.log("started-detach"); setTimeout(() => {}, 30000);\n', "utf-8");

    const res = await bashTool.execute(
      {
        command: "node detach.cjs",
        timeout: 1200,
      },
      ctx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/continued as background job job_[a-f0-9]{8}/);
    expect(res.content).toMatch(/started-detach/);

    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    expect(id).toBeTruthy();

    // Process should still be alive and readable via bash_output.
    const out = await bashOutputTool.execute({ job_id: id! }, ctx());
    expect(out.isError).toBeFalsy();
    expect(out.content).toMatch(/started-detach|running|output/i);

    await bashKillTool.execute({ job_id: id! }, ctx());
    unsub();
    // Completion may or may not have fired yet depending on kill timing.
    void completions;
  }, 15_000);
});

describe("bash high-volume output", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-bash-cap-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function ctx(): ToolContext {
    return {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, dir),
    };
  }

  it("keeps draining large output without stopping the command", async () => {
    writeFileSync(join(dir, "big.cjs"), 'process.stdout.write("BEFORE_CAP\\n"+"x".repeat(5*1024*1024)+"\\nAFTER_CAP\\n");\n', "utf-8");
    const res = await bashTool.execute(
      {
        command: "node big.cjs",
        timeout: 10_000,
      },
      ctx(),
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("exit_code: 0");
    expect(res.content).toContain("AFTER_CAP");
    expect(res.content).not.toContain("continued as background job");
    expect(res.content).not.toContain("output exceeded");
  }, 20_000);
});

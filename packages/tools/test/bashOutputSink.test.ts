import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BashOutputSink } from "../src/bashOutputSink.js";
import { bashTool } from "@codepilot/tools/bash.js";
import { bashKillTool } from "@codepilot/tools/bashKill.js";
import { bashOutputTool } from "@codepilot/tools/bashOutput.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("BashOutputSink", () => {
  it("keeps live memory to head+tail while the disk log holds the middle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-sink-"));
    const sink = new BashOutputSink(dir);
    sink.push("out", Buffer.from("HEAD\n"));
    sink.push("out", Buffer.from("m".repeat(80_000)));
    sink.push("out", Buffer.from("\nTAIL\n"));
    const preview = sink.preview();
    expect(preview).toContain("HEAD");
    expect(preview).toContain("TAIL");
    expect(preview).toContain("bytes omitted");
    expect(preview.length).toBeLessThan(40_000);
    const full = await sink.readCaptured();
    expect(full).toContain("HEAD");
    expect(full).toContain("TAIL");
    expect(full).toContain("m".repeat(80_000));
    expect(readFileSync(sink.path, "utf-8")).toContain("m".repeat(1000));
    await sink.dispose();
  });

  it("stops writing the disk log at the configured cap while the live tail still updates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-sink-cap-"));
    const sink = new BashOutputSink(dir, 64);
    sink.push("out", Buffer.from("A".repeat(40)));
    sink.push("out", Buffer.from("B".repeat(40)));
    sink.push("out", Buffer.from("TAIL_AFTER_CAP"));
    await sink.flush();
    expect(sink.diskCapped).toBe(true);
    const disk = readFileSync(sink.path, "utf-8");
    expect(disk.length).toBeLessThanOrEqual(64);
    expect(sink.preview()).toContain("TAIL_AFTER_CAP");
    await sink.dispose();
  });
});

function nodeScriptCommand(cwd: string, name: string, source: string): string {
  writeFileSync(join(cwd, name), source, "utf-8");
  // `node` is on PATH in every test/CI environment; using the bare name also
  // avoids a cmd.exe quoting edge when the absolute path contains spaces.
  return `node ${name}`;
}

describe("bash streamed output retrieval", () => {
  it("spills the full middle of a long command into the artifact", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-bash-mid-"));
    let artifactBody = "";
    const ctx: ToolContext = {
      cwd,
      scratchDir: cwd,
      artifact: async (blob) => {
        artifactBody = String(blob);
        return "art_mid";
      },
      readArtifact: async () => artifactBody,
      sandbox: resolveSandbox({ mode: "off" }, cwd),
    };
    const marker = "MIDDLE_MARKER_UNIQUE";
    const script = `process.stdout.write("HEAD_MARKER\\n"+"x".repeat(20000)+"${marker}"+"y".repeat(20000)+"\\nTAIL_MARKER\\n")`;
    const res = await bashTool.execute(
      {
        command: nodeScriptCommand(cwd, "emit-long.mjs", script),
        timeout: 10_000,
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toContain("HEAD_MARKER");
    expect(res.content).toContain("TAIL_MARKER");
    expect(res.content).not.toContain(marker);
    expect(artifactBody).toContain(marker);
    expect(res.artifactRef).toBe("art_mid");
  }, 15_000);

  it("keeps bytes printed before a timeout detach", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-bash-to-mid-"));
    const ctx: ToolContext = {
      cwd,
      scratchDir: cwd,
      artifact: async () => "art",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, cwd),
    };
    const marker = "DETACH_MIDDLE_MARKER";
    const script = `process.stdout.write("H".repeat(100)+"\\n${marker}\\n"+"T".repeat(100)+"\\n"); setTimeout(() => {}, 20000)`;
    const res = await bashTool.execute(
      {
        command: nodeScriptCommand(cwd, "emit-detach.mjs", script),
        timeout: 8_000,
      },
      ctx,
    );
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/continued as background job/);
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    expect(id).toBeTruthy();
    const out = await bashOutputTool.execute({ job_id: id! }, ctx);
    expect(out.content).toContain(marker);
    await bashKillTool.execute({ job_id: id! }, ctx);
  }, 15_000);
});

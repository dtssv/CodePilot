import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jobsDir } from "../src/bashJobs.js";
import { consumeJobLog, readJobLog, readJobLogFrom, setJobLogCursor, getJobLogCursor } from "../src/bashJobLogs.js";
import { bashOutputTool } from "../src/bashOutput.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function seedJobLog(cwd: string, id: string, body: string): void {
  const dir = jobsDir(cwd);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.log`), body, "utf-8");
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      command: "echo",
      cwd,
      startedAt: new Date().toISOString(),
      status: "exited",
      exitCode: 0,
      sandboxed: false,
      sandboxBackend: "none",
    }),
    "utf-8",
  );
}

describe("job log consumption cursor", () => {
  it("readJobLogFrom does not load the whole file when offset is near the end", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-job-big-"));
    const id = "job_big";
    // ~1 MiB of filler then a short trailer — incremental read must not OOM-path
    // via a full-file Buffer (regression for hundreds-of-MB build logs).
    const filler = "x".repeat(1024 * 1024);
    const trailer = "TRAILER_LINE\n";
    seedJobLog(cwd, id, filler + trailer);
    const start = Buffer.byteLength(filler);
    const slice = await readJobLogFrom(cwd, id, start, 10_000);
    expect(slice.text).toBe(trailer);
    expect(slice.fromOffset).toBe(start);
    expect(slice.nextOffset).toBe(start + Buffer.byteLength(trailer));
    expect(slice.totalBytes).toBe(start + Buffer.byteLength(trailer));
  });

  it("readJobLogFrom slices by byte offset and reports nextOffset", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-job-"));
    const id = "job_cursor1";
    seedJobLog(cwd, id, "alpha\nbeta\ngamma\n");
    const first = await readJobLogFrom(cwd, id, 0, 1000);
    expect(first.text).toBe("alpha\nbeta\ngamma\n");
    expect(first.fromOffset).toBe(0);
    expect(first.nextOffset).toBe(Buffer.byteLength("alpha\nbeta\ngamma\n"));
    const mid = await readJobLogFrom(cwd, id, first.nextOffset);
    expect(mid.text).toBe("(no new output)");
    expect(mid.nextOffset).toBe(first.nextOffset);
  });

  it("consumeJobLog advances the server-side cursor across polls", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-job-"));
    const id = "job_cursor2";
    seedJobLog(cwd, id, "one\n");
    setJobLogCursor(cwd, id, 0);
    const a = await consumeJobLog(cwd, id);
    expect(a.text).toBe("one\n");
    expect(getJobLogCursor(cwd, id)).toBe(a.nextOffset);
    writeFileSync(join(jobsDir(cwd), `${id}.log`), "one\ntwo\n", "utf-8");
    const b = await consumeJobLog(cwd, id);
    expect(b.text).toBe("two\n");
    expect(b.fromOffset).toBe(a.nextOffset);
  });

  it("readJobLog tail does not move the cursor", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-job-"));
    const id = "job_cursor3";
    seedJobLog(cwd, id, "a\nb\nc");
    setJobLogCursor(cwd, id, 0);
    await consumeJobLog(cwd, id);
    const after = getJobLogCursor(cwd, id);
    const tail = await readJobLog(cwd, id, 2);
    expect(tail).toContain("b\nc");
    expect(getJobLogCursor(cwd, id)).toBe(after);
  });
});

describe("bash_output tool cursor", () => {
  it("default poll is incremental; tail dumps without advancing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-bout-"));
    const id = "job_bout1";
    seedJobLog(cwd, id, "line1\nline2\n");
    setJobLogCursor(cwd, id, 0);
    const ctx = { cwd, sessionId: "s1" } as unknown as ToolContext;

    const first = await bashOutputTool.execute({ job_id: id }, ctx);
    expect(first.isError).toBeUndefined();
    expect(first.content).toMatch(/next_offset/);
    expect(first.content).toContain("line1\nline2\n");

    const second = await bashOutputTool.execute({ job_id: id }, ctx);
    expect(second.content).toContain("(no new output)");

    writeFileSync(join(jobsDir(cwd), `${id}.log`), "line1\nline2\nline3\n", "utf-8");
    const third = await bashOutputTool.execute({ job_id: id }, ctx);
    expect(third.content).toContain("line3\n");
    expect(third.content).not.toMatch(/line1\nline2\nline3/);

    const dump = await bashOutputTool.execute({ job_id: id, tail: 10 }, ctx);
    expect(dump.content).toContain("line1\nline2\nline3\n");

    const fourth = await bashOutputTool.execute({ job_id: id }, ctx);
    expect(fourth.content).toContain("(no new output)");
  });

  it("spills large poll and tail chunks to an artifact with a bounded tail view", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-bout-spill-"));
    const id = "job_bout_spill";
    const head = "HEAD_MARKER\n";
    const tail = "\nTAIL_MARKER\n";
    const body = `${head}${"x".repeat(30_000)}${tail}`;
    seedJobLog(cwd, id, body);
    setJobLogCursor(cwd, id, 0);
    const artifacts = new Map<string, string>();
    const ctx = {
      cwd,
      artifact: async (blob: string) => {
        const ref = `art_${artifacts.size}`;
        artifacts.set(ref, String(blob));
        return ref;
      },
      readArtifact: async (ref: string) => artifacts.get(ref) ?? "",
    } as unknown as ToolContext;

    const poll = await bashOutputTool.execute({ job_id: id }, ctx);
    expect(poll.content).toContain("chars omitted");
    expect(poll.content).toContain("HEAD_MARKER");
    expect(poll.content).toContain("TAIL_MARKER");
    expect(poll.artifactRef).toBeTruthy();
    expect(artifacts.get(poll.artifactRef!)).toBe(body);
    expect(poll.content.length).toBeLessThan(4_000);
    const structured = (poll.structuredContent as { output: string }).output;
    expect(structured).toContain("HEAD_MARKER");
    expect(structured).toContain("TAIL_MARKER");
    expect(structured.length).toBeLessThan(3_800);

    const tailPoll = await bashOutputTool.execute({ job_id: id, tail: 1000 }, ctx);
    expect(tailPoll.content).toContain("chars omitted");
    expect(tailPoll.artifactRef).toBeTruthy();
    expect(tailPoll.content.length).toBeLessThan(4_000);
  });
});

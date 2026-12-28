// Foreground bash streams a bounded live-output preview as `bash_output`
// transient events, so long builds show progress instead of a silent spinner.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { bashTool } from "../src/tools/index.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("bash live output streaming", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-bashlive-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function ctx(events: Event[] | null, toolCallId?: string): ToolContext {
    return {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "off" }, dir),
      toolCallId,
      emitEvent: events
        ? async (e) => {
            events.push(e as Event);
          }
        : undefined,
    } as ToolContext;
  }

  it("emits throttled bash_output previews correlated by toolCallId", async () => {
    const events: Event[] = [];
    const res = await bashTool.execute(
      {
        // Multiple output bursts with pauses so several throttle windows pass.
        command: "sh -c 'echo burst-one; sleep 0.3; echo burst-two; sleep 0.3; echo burst-three'",
        timeout: 10_000,
      },
      ctx(events, "call_1"),
    );
    expect(res.isError).toBeFalsy();

    const previews = events.filter((e) => e.type === "bash_output");
    expect(previews.length).toBeGreaterThan(0);
    for (const p of previews) {
      expect(p.type === "bash_output" && p.toolCallId).toBe("call_1");
      expect(p.type === "bash_output" && p.tail.length).toBeGreaterThan(0);
    }
    // The final preview (or the union of previews) reflects what the command
    // actually printed — previews are tails, so the last one carries burst-two
    // onward at minimum.
    const last = previews[previews.length - 1]!;
    expect(last.type === "bash_output" && last.tail).toMatch(/burst/);
    // Throttling: bursts within one window coalesce — we never emit one event
    // per chunk for a fast command.
    expect(previews.length).toBeLessThanOrEqual(8);
  });

  it("flags truncation when output exceeds the preview budget", async () => {
    const events: Event[] = [];
    await bashTool.execute(
      {
        // ~8KB of output vs the 4KB preview budget.
        command: "sh -c 'i=0; while [ $i -lt 200 ]; do echo line-$i-padding-padding; i=$((i+1)); done'",
        timeout: 10_000,
      },
      ctx(events, "call_big"),
    );
    const previews = events.filter((e) => e.type === "bash_output");
    expect(previews.length).toBeGreaterThan(0);
    const last = previews[previews.length - 1]!;
    expect(last.type === "bash_output" && last.truncated).toBe(true);
    // The tail shows the END of the stream.
    expect(last.type === "bash_output" && last.tail).toMatch(/line-19\d/);
    expect(last.type === "bash_output" && last.tail.length).toBeLessThanOrEqual(4096 + 64);
  });

  it("emits nothing when the context carries no event channel or call id", async () => {
    const _events: Event[] = [];
    const res = await bashTool.execute({ command: "echo hi", timeout: 5_000 }, ctx(null));
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/hi/);
    // No crash, no events — the channel is opt-in per execution context.
    const events2: Event[] = [];
    await bashTool.execute({ command: "echo hi2", timeout: 5_000 }, ctx(events2));
    expect(events2.filter((e) => e.type === "bash_output")).toHaveLength(0);
  });

  it("does not stream output for background jobs (they are polled by design)", async () => {
    const events: Event[] = [];
    writeFileSync(join(dir, "bg.cjs"), 'console.log("bg-out"); setTimeout(() => {}, 250);\n', "utf-8");
    const res = await bashTool.execute(
      {
        command: "node bg.cjs",
        run_in_background: true,
        timeout: 5_000,
      },
      ctx(events, "call_bg"),
    );
    expect(res.content).toMatch(/started background job/);
    expect(events.filter((e) => e.type === "bash_output")).toHaveLength(0);
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    if (id) {
      const { bashKillTool } = await import("../src/tools/index.js");
      await bashKillTool.execute({ job_id: id }, ctx(null));
    }
  });
});

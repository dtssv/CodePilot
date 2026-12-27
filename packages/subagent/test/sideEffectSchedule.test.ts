// Real-tool schedule: only proven-read-only calls overlap, side-effecting
// calls wait for the seal and then run exclusively in model order, and a
// later read cannot pass a pending write.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolScheduler, parallelSafeFromTools, sideEffectsFromTools } from "@codepilot/agentloop/toolScheduler.js";
import { bashTool } from "@codepilot/tools/bash.js";
import { readFileTool } from "@codepilot/tools/readFile.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { editFileTool } from "@codepilot/tools/editFile.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext, ToolDef } from "@codepilot/kernel/types.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";

const tools = new Map<string, ToolDef<never>>([
  ["bash", bashTool as ToolDef<never>],
  ["read_file", readFileTool as ToolDef<never>],
  ["write_file", writeFileTool as ToolDef<never>],
  ["edit_file", editFileTool as ToolDef<never>],
]);

type CallSpec = { id: string; name: string; input: Record<string, unknown> };

function tc(spec: CallSpec): ToolUseBlock {
  return {
    type: "tool_use",
    id: spec.id,
    name: spec.name,
    input: spec.input,
  } as ToolUseBlock;
}

describe("side-effect schedule with real tools", () => {
  let dir: string;
  let ctx: ToolContext;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-sidefx-"));
    await writeFile(join(dir, "a.txt"), "hello\n");
    await writeFile(join(dir, "b.txt"), "world\n");
    ctx = {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "workspace-write" }, dir),
    } as ToolContext;
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function lookup(name: string) {
    return tools.get(name);
  }

  async function runPair(left: CallSpec, right: CallSpec): Promise<{ maxInFlight: number; started: string[] }> {
    const started: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const sched = new ToolScheduler({
      isParallelSafe: parallelSafeFromTools(lookup),
      hasSideEffects: sideEffectsFromTools(lookup),
      run: async (call) => {
        started.push(call.id);
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          // Hold the slot long enough for a genuinely overlapping peer to start.
          await new Promise((r) => setTimeout(r, 25));
          const def = tools.get(call.name)!;
          const result = await def.execute(call.input as never, ctx);
          return { content: result.content, isError: result.isError };
        } finally {
          inFlight--;
        }
      },
    });
    sched.admit(tc(left));
    sched.admit(tc(right));
    await sched.awaitAll();
    return { maxInFlight, started };
  }

  const read = (id: string, path: string): CallSpec => ({
    id,
    name: "read_file",
    input: { path },
  });
  const write = (id: string, path: string): CallSpec => ({
    id,
    name: "write_file",
    input: { path, content: `${id}\n` },
  });
  const edit = (id: string, path: string, search: string, replace: string): CallSpec => ({
    id,
    name: "edit_file",
    input: { path, search, replace },
  });
  const bashRo = (id: string, file: string): CallSpec => ({
    id,
    name: "bash",
    input: { command: `cat ${file}` },
  });
  const bashMut = (id: string, file: string): CallSpec => ({
    id,
    name: "bash",
    input: { command: `echo ${id} > ${file}` },
  });

  it("starts only unblocked side-effect-free calls before the seal", async () => {
    const started: string[] = [];
    const sched = new ToolScheduler({
      isParallelSafe: parallelSafeFromTools(lookup),
      hasSideEffects: sideEffectsFromTools(lookup),
      run: async (call) => {
        started.push(call.id);
        const def = tools.get(call.name)!;
        const result = await def.execute(call.input as never, ctx);
        return { content: result.content, isError: result.isError };
      },
    });
    sched.admit(tc(read("r", "a.txt")));
    sched.admit(tc(write("w", "c.txt")));
    sched.admit(tc(bashRo("rb", "a.txt")));
    sched.admit(tc(bashMut("wb", "d.txt")));
    await new Promise((r) => setTimeout(r, 50));
    expect(started).toEqual(["r"]);
    expect(started).not.toContain("w");
    expect(started).not.toContain("rb");
    expect(started).not.toContain("wb");
    await sched.awaitAll();
    expect(started).toEqual(["r", "w", "rb", "wb"]);
    expect(await readFile(join(dir, "c.txt"), "utf8")).toBe("w\n");
    expect(await readFile(join(dir, "d.txt"), "utf8")).toContain("wb");
  });

  it("overlaps two read-only bash calls", async () => {
    const { maxInFlight } = await runPair(bashRo("b1", "a.txt"), bashRo("b2", "b.txt"));
    expect(maxInFlight).toBe(2);
  });

  it.each([
    ["read", "read", read("x", "a.txt"), read("y", "b.txt"), 2],
    ["read", "write", read("x", "a.txt"), write("y", "rw.txt"), 1],
    ["read", "edit", read("x", "a.txt"), edit("y", "b.txt", "world", "earth"), 1],
    ["read", "bash-ro", read("x", "a.txt"), bashRo("y", "b.txt"), 2],
    ["read", "bash-mut", read("x", "a.txt"), bashMut("y", "rmut.txt"), 1],
    ["write", "write", write("x", "w1.txt"), write("y", "w2.txt"), 1],
    ["write", "edit", write("x", "we.txt"), edit("y", "a.txt", "hello", "hi"), 1],
    ["write", "bash-ro", write("x", "wbash.txt"), bashRo("y", "a.txt"), 1],
    ["write", "bash-mut", write("x", "wmut.txt"), bashMut("y", "wbmut.txt"), 1],
    ["edit", "edit", edit("x", "a.txt", "hello", "hey"), edit("y", "b.txt", "world", "earth"), 1],
    ["edit", "bash-ro", edit("x", "a.txt", "hello", "hey"), bashRo("y", "b.txt"), 1],
    ["edit", "bash-mut", edit("x", "a.txt", "hello", "hey"), bashMut("y", "emut.txt"), 1],
    ["bash-ro", "bash-mut", bashRo("x", "a.txt"), bashMut("y", "rbmut.txt"), 1],
    ["bash-mut", "bash-mut", bashMut("x", "m1.txt"), bashMut("y", "m2.txt"), 1],
  ] as const)("pairwise %s × %s max in-flight %s", async (_a, _b, left, right, expected) => {
    const { maxInFlight } = await runPair(left, right);
    expect(maxInFlight).toBe(expected);
  });

  it("skips later side effects after the first side-effect failure", async () => {
    const ran: string[] = [];
    const sched = new ToolScheduler({
      isParallelSafe: parallelSafeFromTools(lookup),
      hasSideEffects: sideEffectsFromTools(lookup),
      cancelPendingExclusivesOnFailure: {
        content: "skipped",
        isError: true,
        error: { code: "superseded", retryable: true, origin: "runtime" },
      },
      run: async (call) => {
        ran.push(call.id);
        if (call.id === "w")
          return {
            content: "boom",
            isError: true,
            error: { code: "io", retryable: false, origin: "runtime" },
          };
        const def = tools.get(call.name)!;
        const result = await def.execute(call.input as never, ctx);
        return { content: result.content, isError: result.isError };
      },
    });
    sched.admit(tc(write("w", "f.txt")));
    sched.admit(tc(edit("e", "a.txt", "hello", "nope")));
    const results = await sched.awaitAll();
    expect(ran).toEqual(["w"]);
    expect(results[1]?.content).toBe("skipped");
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("hello\n");
  });
});

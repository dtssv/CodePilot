import { describe, expect, it } from "vitest";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";
import { ToolScheduler } from "@codepilot/agentloop/toolScheduler.js";
import type { ToolExecResult } from "@codepilot/agentloop/agentTools.js";

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function call(id: string, name: string): ToolUseBlock {
  return { type: "tool_use", id, name, input: { id } } as ToolUseBlock;
}

const READ = new Set(["read_file", "grep"]);
const WRITE = new Set(["write_file", "edit_file"]);

describe("loop scheduler invariants", () => {
  it("holds one-result, no-preseal-side-effect, and kept-started-result across random interleavings", async () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = mulberry32(seed);
      const started: string[] = [];
      const finished = new Map<string, ToolExecResult>();
      const sched = new ToolScheduler({
        isParallelSafe: (tc) => READ.has(tc.name),
        hasSideEffects: (tc) => WRITE.has(tc.name),
        run: async (tc) => {
          started.push(tc.id);
          const delay = Math.floor(rand() * 8);
          await new Promise((r) => setTimeout(r, delay));
          const result = { content: `ok:${tc.id}` };
          finished.set(tc.id, result);
          return result;
        },
      });

      const names = ["read_file", "grep", "write_file", "edit_file"];
      const admitted: ToolUseBlock[] = [];
      const n = 1 + Math.floor(rand() * 6);
      for (let i = 0; i < n; i++) {
        const tc = call(`c${seed}_${i}`, names[Math.floor(rand() * names.length)]!);
        admitted.push(tc);
        sched.admit(tc);
        if (rand() < 0.3) await new Promise((r) => setTimeout(r, 1));
      }

      for (const tc of admitted) {
        if (WRITE.has(tc.name)) {
          expect(started.includes(tc.id), `seed ${seed}: side effect ${tc.id} started before seal`).toBe(false);
        }
      }

      const abort = rand() < 0.35;
      if (abort) sched.discard();
      const results = await sched.awaitAll();
      expect(results).toHaveLength(admitted.length);
      for (let i = 0; i < admitted.length; i++) {
        const tc = admitted[i]!;
        const result = results[i]!;
        expect(result, `seed ${seed}: missing result for ${tc.id}`).toBeTruthy();
        if (started.includes(tc.id) && finished.has(tc.id)) {
          expect(result.content).toBe(`ok:${tc.id}`);
        }
      }
      expect(new Set(results.map((_, i) => admitted[i]!.id)).size).toBe(admitted.length);
    }
  }, 30_000);
});

import { describe, expect, it } from "vitest";
import { extractFileLedger, formatFileLedger, mergeFileLedgers } from "@codepilot/context/fileLedger.js";
import { buildLocalHandoffSummary } from "@codepilot/context/summarize.js";
import type { Event } from "../src/types.js";

function toolCall(name: string, input: Record<string, unknown>): Event {
  return {
    type: "tool_call",
    id: `tc_${name}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    input,
  };
}

describe("extractFileLedger", () => {
  it("splits read vs modified and demotes overlapping paths to modified", () => {
    const events: Event[] = [
      toolCall("read_file", { path: "src/a.ts" }),
      toolCall("read_file", { path: "src/b.ts" }),
      toolCall("edit_file", { path: "src/a.ts" }),
      toolCall("write_file", { path: "src/c.ts" }),
      toolCall("grep", { path: "src", pattern: "foo" }),
    ];
    const ledger = extractFileLedger(events);
    expect(ledger.modified).toEqual(["src/a.ts", "src/c.ts"]);
    expect(ledger.read).toEqual(["src", "src/b.ts"]);
  });

  it("parses apply_patch Move/Update headers", () => {
    const patch = "*** Update File: packages/core/src/a.ts\n@@\n-x\n+y\n" + "*** Move to: packages/core/src/b.ts\n";
    const ledger = extractFileLedger([toolCall("apply_patch", { patch })]);
    expect(ledger.modified).toEqual(["packages/core/src/a.ts", "packages/core/src/b.ts"]);
  });
});

describe("mergeFileLedgers", () => {
  it("keeps modified across rounds and drops read-of-modified", () => {
    const merged = mergeFileLedgers({ read: ["old.ts", "shared.ts"], modified: ["m1.ts"] }, { read: ["shared.ts", "new.ts"], modified: ["shared.ts"] });
    expect(merged.modified).toContain("shared.ts");
    expect(merged.modified).toContain("m1.ts");
    expect(merged.read).not.toContain("shared.ts");
    expect(merged.read).toContain("old.ts");
    expect(merged.read).toContain("new.ts");
  });
});

describe("formatFileLedger + local handoff", () => {
  it("injects structured tags into the local handoff", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "fix the bug" }],
      },
      toolCall("read_file", { path: "src/bug.ts" }),
      toolCall("edit_file", { path: "src/bug.ts" }),
    ];
    const handoff = buildLocalHandoffSummary(events);
    expect(handoff).toMatch(/<modified-files>\nsrc\/bug\.ts\n<\/modified-files>/);
    expect(handoff).toMatch(/`src\/bug\.ts` — modified/);
    expect(formatFileLedger(extractFileLedger(events))).toContain("modified-files");
  });
});

describe("file_ledger survives trimEventsToBudget", () => {
  it("emits a file_ledger event alongside the handoff stub", async () => {
    const { trimEventsToBudget } = await import("@codepilot/context/summarize.js");
    const events: Event[] = [];
    for (let i = 0; i < 20; i++) {
      events.push({
        type: "message",
        id: `u${i}`,
        role: "user",
        content: [{ type: "text", text: `ask ${i} `.repeat(40) }],
      });
      events.push({
        type: "message",
        id: `a${i}`,
        role: "assistant",
        content: [
          { type: "text", text: `ans ${i}` },
          {
            type: "tool_use",
            id: `c${i}`,
            name: "edit_file",
            input: { path: `f${i}.ts` },
          },
        ],
      });
      events.push({
        type: "tool_call",
        id: `c${i}`,
        name: "edit_file",
        input: { path: `f${i}.ts` },
      });
      events.push({
        type: "tool_result",
        toolCallId: `c${i}`,
        name: "edit_file",
        content: "ok",
      });
    }
    const { events: out, trimmed } = trimEventsToBudget(events, 800, {
      keepRecentMessages: 2,
    });
    expect(trimmed).toBe(true);
    const ledgers = out.filter((e) => e.type === "file_ledger");
    expect(ledgers.length).toBeGreaterThan(0);
    const last = ledgers[ledgers.length - 1]!;
    expect(last.type).toBe("file_ledger");
    if (last.type === "file_ledger") {
      expect(last.modified.length).toBeGreaterThan(0);
      expect(last.modified.every((p) => p.endsWith(".ts"))).toBe(true);
    }
  });
});

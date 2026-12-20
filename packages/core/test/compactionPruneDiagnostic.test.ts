import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";
import { sessionMaybePruneToolResults } from "../src/session/compactionBind.js";

function pruneHost(events: Event[]) {
  return {
    disposed: false,
    config: {
      toolResultPrune: true,
      toolResultPruneMinChars: 100,
      toolResultPruneTriggerChars: 100,
      autoCompact: false,
      contextWindow: 100_000,
    },
    events,
    foldedToolResultStubs: new Map<string, string>(),
    persisted: [] as Event[],
    async persistEvent(): Promise<void> {
      throw new Error("disk full");
    },
    notify(): void {},
  };
}

function pruneableEvents(): Event[] {
  const events: Event[] = [
    {
      type: "tool_result",
      toolCallId: "old",
      name: "bash",
      content: "x".repeat(500),
    },
  ];
  for (let i = 0; i < 10; i++) {
    events.push({
      type: "message",
      id: `m${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: "recent" }],
    });
  }
  return events;
}

describe("compaction prune diagnostics", () => {
  it("records a structured diagnostic when the best-effort prune commit fails", async () => {
    const host = pruneHost(pruneableEvents());
    await expect(sessionMaybePruneToolResults(host as never)).rejects.toThrow("disk full");
    const diagnostic = host.events.find(
      (e) => (e as { type: string }).type === "compaction_diagnostic",
    ) as unknown as {
      trigger?: string;
      phase?: string;
      implementation?: string;
      cachePreserved?: boolean;
      reason?: string;
    } | undefined;
    expect(diagnostic).toMatchObject({
      trigger: "auto",
      phase: "prune",
      implementation: "local-prune",
      cachePreserved: true,
    });
    expect(diagnostic?.reason).toContain("disk full");
  });
});

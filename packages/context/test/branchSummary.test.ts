// Branch summarization: abandoned-span collection, budget preparation,
// structured generation, and the navigation orchestrator.

import { describe, expect, it } from "vitest";
import {
  collectBranchEvents,
  prepareBranchEvents,
  generateBranchSummary,
  buildBranchSummaryEventForNavigation,
  BRANCH_SUMMARY_PREAMBLE,
} from "../src/branchSummary.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ChatProvider, ProviderStreamEvent, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";

// --- fixtures ---------------------------------------------------------------

let seq = 0;
function msg(role: "user" | "assistant", text: string, nodeId: string, parent?: string, extra: Record<string, unknown> = {}): Event {
  return {
    type: "message",
    id: `m${++seq}`,
    role,
    content: [{ type: "text", text }],
    nodeId,
    treeParent: parent,
    ...extra,
  } as unknown as Event;
}

function toolMsg(nodeId: string, parent: string | undefined, calls: Array<[string, unknown]>): Event {
  return {
    type: "message",
    id: `m${++seq}`,
    role: "assistant",
    content: calls.map(([name, input], i) => ({
      type: "tool_use",
      id: `t${seq}_${i}`,
      name,
      input,
    })),
    nodeId,
    treeParent: parent,
  } as unknown as Event;
}

/** Linear chain a1→a2→a3, branching at a2 into b1→b2. */
function branchedTree(): { events: Event[] } {
  seq = 0;
  const events: Event[] = [
    msg("user", "root question", "n1"),
    msg("assistant", "root answer", "n2", "n1"),
    msg("user", "mainline follow-up", "n3", "n2"),
    msg("assistant", "mainline answer", "n4", "n3"),
    msg("user", "branch question", "n5", "n2"),
    msg("assistant", "branch answer", "n6", "n5"),
  ];
  return { events };
}

function fauxProvider(reply: string, capture?: (opts: StreamChatOptions) => void): ChatProvider {
  return {
    smallModel: "faux-small",
    async *stream(opts: StreamChatOptions): AsyncGenerator<ProviderStreamEvent> {
      capture?.(opts);
      yield {
        kind: "text_delta",
        messageId: "x",
        text: reply,
      } as ProviderStreamEvent;
    },
  } as unknown as ChatProvider;
}

// --- collection -------------------------------------------------------------

describe("collectBranchEvents", () => {
  it("collects the abandoned span when moving to a sibling branch", () => {
    const { events } = branchedTree();
    const got = collectBranchEvents(events, "n4", "n6");
    // common ancestor is n2; the span n4..n3 is abandoned, chronological.
    expect(got.map((e) => e.nodeId)).toEqual(["n3", "n4"]);
  });

  it("collects nothing when moving forward within the same branch", () => {
    const { events } = branchedTree();
    expect(collectBranchEvents(events, "n2", "n4")).toEqual([]);
  });

  it("collects the tail when moving backward within the same branch", () => {
    const { events } = branchedTree();
    const got = collectBranchEvents(events, "n4", "n2");
    expect(got.map((e) => e.nodeId)).toEqual(["n3", "n4"]);
  });

  it("returns empty for same-position or missing-leaf moves", () => {
    const { events } = branchedTree();
    expect(collectBranchEvents(events, "n4", "n4")).toEqual([]);
    expect(collectBranchEvents(events, undefined, "n4")).toEqual([]);
  });

  it("crossing to the other branch trunk collects only the abandoned side", () => {
    const { events } = branchedTree();
    const got = collectBranchEvents(events, "n6", "n4");
    expect(got.map((e) => e.nodeId)).toEqual(["n5", "n6"]);
  });
});

// --- preparation ------------------------------------------------------------

describe("prepareBranchEvents", () => {
  it("serializes roles, compresses tool calls, and extracts file operations", () => {
    seq = 0;
    const events: Event[] = [
      msg("user", "fix the parser", "n1"),
      toolMsg("n2", "n1", [
        ["read_file", { path: "/src/parser.ts" }],
        ["edit_file", { path: "/src/parser.ts", old_string: "a", new_string: "b" }],
        ["bash", { command: "npm test" }],
      ]),
    ];
    const prep = prepareBranchEvents(events, 0);
    expect(prep.transcript).toContain("User: fix the parser");
    expect(prep.transcript).toContain("[tool: read_file] /src/parser.ts");
    expect(prep.transcript).toContain("[tool: bash] npm test");
    expect(prep.readFiles).toEqual(["/src/parser.ts"]);
    expect(prep.modifiedFiles).toEqual(["/src/parser.ts"]);
  });

  it("drops oldest entries first when over budget but squeezes summaries in", () => {
    seq = 0;
    const big = "x".repeat(400);
    const events: Event[] = [
      msg("user", big, "n1"),
      {
        type: "compaction",
        summary: "compressed earlier work",
        nodeId: "n2",
        treeParent: "n1",
      } as unknown as Event,
      msg("assistant", "recent answer", "n3", "n2"),
    ];
    // Budget fits the summary + recent answer but not the ~100-token first message.
    const prep = prepareBranchEvents(events, 20);
    expect(prep.transcript).not.toContain(big);
    expect(prep.transcript).toContain("compressed earlier work");
    expect(prep.transcript).toContain("recent answer");
  });

  it("accumulates file ledgers from nested branch summaries", () => {
    seq = 0;
    const events: Event[] = [
      {
        type: "branch_summary",
        summary: "nested",
        fromNodeId: "nx",
        readFiles: ["/a.ts"],
        modifiedFiles: ["/b.ts"],
        nodeId: "n1",
      } as unknown as Event,
      toolMsg("n2", "n1", [["read_file", { path: "/c.ts" }]]),
    ];
    const prep = prepareBranchEvents(events, 0);
    expect(prep.readFiles).toEqual(["/a.ts", "/c.ts"]);
    expect(prep.modifiedFiles).toEqual(["/b.ts"]);
  });
});

// --- generation -------------------------------------------------------------

describe("generateBranchSummary", () => {
  it("serializes the transcript inside conversation tags and prepends the preamble", async () => {
    let captured: StreamChatOptions | undefined;
    const provider = fauxProvider("## Goal\nDid the thing", (o) => {
      captured = o;
    });
    const prep = prepareBranchEvents([msg("user", "hello branch", "n1")], 0);
    const result = await generateBranchSummary(provider, prep);
    const text = (captured!.messages[0]!.content[0] as { text: string }).text;
    expect(text).toContain("<conversation>");
    expect(text).toContain("User: hello branch");
    expect(text).toContain("</conversation>");
    expect(captured!.systemPrompt).toContain("Never continue the conversation");
    expect(result.summary.startsWith(BRANCH_SUMMARY_PREAMBLE)).toBe(true);
    expect(result.summary).toContain("## Goal");
  });

  it("appends the file ledger when files were touched", async () => {
    const provider = fauxProvider("## Goal\nx");
    seq = 0;
    const events: Event[] = [toolMsg("n1", undefined, [["write_file", { path: "/out.ts" }]])];
    const prep = prepareBranchEvents(events, 0);
    const result = await generateBranchSummary(provider, prep);
    expect(result.summary).toContain("## Files");
    expect(result.summary).toContain("Modified: /out.ts");
    expect(result.modifiedFiles).toEqual(["/out.ts"]);
  });

  it("throws on empty or erroring provider responses", async () => {
    const empty = await generateBranchSummary(fauxProvider(""), prepareBranchEvents([msg("user", "q", "n1")], 0)).catch((e: Error) => e);
    expect(empty).toBeInstanceOf(Error);
    const erring = {
      smallModel: "x",
      async *stream(): AsyncGenerator<ProviderStreamEvent> {
        yield { kind: "error", message: "boom" } as ProviderStreamEvent;
      },
    } as unknown as ChatProvider;
    await expect(generateBranchSummary(erring, prepareBranchEvents([msg("user", "q", "n2")], 0))).rejects.toThrow("boom");
  });
});

// --- orchestrator -----------------------------------------------------------

describe("buildBranchSummaryEventForNavigation", () => {
  it("builds the event end-to-end through an injected provider", async () => {
    const { events } = branchedTree();
    const ev = await buildBranchSummaryEventForNavigation(events, "n4", "n6", {} as never, {
      providerOverride: fauxProvider("## Goal\nexplored mainline"),
    });
    expect(ev).not.toBeNull();
    expect(ev!.type).toBe("branch_summary");
    expect(ev!.fromNodeId).toBe("n4");
    expect(ev!.summary).toContain("explored mainline");
  });

  it("returns null when nothing is abandoned", async () => {
    const { events } = branchedTree();
    const ev = await buildBranchSummaryEventForNavigation(events, "n2", "n4", {} as never, {
      providerOverride: fauxProvider("unused"),
    });
    expect(ev).toBeNull();
  });
});

// --- end-to-end through the navigation implementation ------------------------

import { branchFromImpl, type BranchNavHost } from "../src/branchSummary.js";
import { branchPathIds } from "@codepilot/session-store/treePath.js";
function memoryHost(
  events: Event[],
  leaf: string,
  provider: ChatProvider,
): BranchNavHost & {
  persistedEvents: Event[];
  reloaded: number;
} {
  const host = {
    readOnly: false,
    id: "test-session-bs",
    config: {} as never,
    persisted: events.slice(),
    allPersisted: events.slice(),
    treeLeafNodeId: leaf,
    lastPersistedLinkId: undefined,
    providerOverride: provider,
    persistedEvents: [] as Event[],
    reloaded: 0,
    history: {
      getBranchTree() {
        const nodes = new Map<string, unknown>();
        for (const e of events) if (typeof e.nodeId === "string") nodes.set(e.nodeId, e);
        return { nodes };
      },
    },
    setLastPersistedLinkId(value: string | undefined) {
      host.lastPersistedLinkId = value;
    },
    lifecycle: {
      async reloadFromDisk() {
        host.reloaded++;
        // Mirror the real reload: the working set becomes the destination path.
        const ids = new Set(branchPathIds(host.allPersisted, host.treeLeafNodeId));
        host.persisted = host.allPersisted.filter((e) => typeof e.nodeId === "string" && ids.has(e.nodeId));
      },
    },
    async persistEvent(e: Event) {
      host.persistedEvents.push(e);
      host.allPersisted.push(e);
    },
  };
  return host;
}

describe("branchFromImpl end-to-end", () => {
  it("summarizes the abandoned span and persists it onto the destination branch", async () => {
    const { events } = branchedTree();
    let capturedPrompt = "";
    const provider = fauxProvider("## Goal\nmainline work", (o) => {
      capturedPrompt = (o.messages[0]!.content[0] as { text: string }).text;
    });
    const host = memoryHost(events, "n6", provider);
    await branchFromImpl(host, "n4");
    expect(host.reloaded).toBe(1);
    expect(host.persistedEvents).toHaveLength(2);
    const branch = host.persistedEvents[0]!;
    expect(branch.type).toBe("branch");
    expect(branch).toMatchObject({
      fromNodeId: "n6",
      toNodeId: "n4",
      treeParent: "n4",
    });
    const bs = host.persistedEvents[1]!;
    expect(bs.type).toBe("branch_summary");
    expect((bs as { fromNodeId: string }).fromNodeId).toBe("n6");
    // The serialized transcript carries the abandoned branch's content, not the trunk's.
    expect(capturedPrompt).toContain("branch question");
    expect(capturedPrompt).not.toContain("mainline follow-up");
  });

  it("navigates without summarizing when the move abandons nothing", async () => {
    const { events } = branchedTree();
    let called = false;
    const provider = fauxProvider("unused", () => {
      called = true;
    });
    const host = memoryHost(events, "n2", provider);
    await branchFromImpl(host, "n4");
    expect(host.persistedEvents).toHaveLength(1);
    expect(host.persistedEvents[0]).toMatchObject({
      type: "branch",
      toNodeId: "n4",
      treeParent: "n4",
    });
    expect(called).toBe(false);
  });

  it("still navigates when summarization throws", async () => {
    const { events } = branchedTree();
    const erring = {
      smallModel: "x",
      async *stream(): AsyncGenerator<ProviderStreamEvent> {
        yield {
          kind: "error",
          message: "provider down",
        } as ProviderStreamEvent;
      },
    } as unknown as ChatProvider;
    const host = memoryHost(events, "n6", erring);
    await branchFromImpl(host, "n4"); // must not throw
    expect(host.reloaded).toBe(1);
    expect(host.persistedEvents).toHaveLength(1);
    expect(host.persistedEvents[0]?.type).toBe("branch");
  });

  it("rejects unknown nodes and read-only sessions before touching anything", async () => {
    const { events } = branchedTree();
    const host = memoryHost(events, "n6", fauxProvider("x"));
    await expect(branchFromImpl(host, "n99")).rejects.toThrow(/not found/);
    const ro = {
      ...memoryHost(events, "n6", fauxProvider("x")),
      readOnly: true,
    };
    await expect(branchFromImpl(ro, "n4")).rejects.toThrow(/read-only/);
  });
});

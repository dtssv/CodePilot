// branchTreeView: chain compression, active-first ordering, leaf visibility,
// filter modes, token search, folding, corrupt-graph degradation.

import { describe, expect, it } from "vitest";
import { buildBranchRows, summarizeBranchEvent, type BranchNodeSummary } from "@codepilot/contracts/branchTreeView.js";
import type { Event } from "@codepilot/contracts/events.js";

function userMsg(text: string): Event {
  return {
    type: "message",
    role: "user",
    content: [{ type: "text", text }],
    ts: 1,
  } as Event;
}
function assistantMsg(text: string): Event {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    ts: 1,
  } as Event;
}

/** Build summaries for a linear or branched fixture. `spec` entries are
 * [id, parentId, event]. */
function summaries(spec: [string, string | undefined, Event][]): BranchNodeSummary[] {
  return spec.map(([id, parent, ev], index) => summarizeBranchEvent(ev, id, parent, index));
}

function linearSpec(n: number): [string, string | undefined, Event][] {
  const out: [string, string | undefined, Event][] = [];
  for (let i = 0; i < n; i++) {
    out.push([`n${i}`, i === 0 ? undefined : `n${i - 1}`, i % 2 === 0 ? userMsg(`q${i}`) : assistantMsg(`a${i}`)]);
  }
  return out;
}

describe("buildBranchRows chain compression", () => {
  it("keeps a linear chain completely flat", () => {
    const rows = buildBranchRows(summaries(linearSpec(5)), { mode: "all" });
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row.prefix).toBe("");
    expect(rows.map((r) => r.id)).toEqual(["n0", "n1", "n2", "n3", "n4"]);
  });

  it("indents only below a genuine branch point", () => {
    // n0 -> n1 -> n2 branches into a1-chain and b1-chain
    const spec: [string, string | undefined, Event][] = [
      ["n0", undefined, userMsg("root")],
      ["n1", "n0", userMsg("branch here")],
      ["a1", "n1", assistantMsg("old answer")],
      ["a2", "a1", userMsg("old followup")],
      ["b1", "n1", assistantMsg("new answer")],
      ["b2", "b1", userMsg("new followup")],
    ];
    const rows = buildBranchRows(summaries(spec), {
      mode: "all",
      leafId: "b2",
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("n0")!.prefix).toBe("");
    expect(byId.get("n1")!.prefix).toBe("");
    // active branch (b, leaf b2) sorts first; inactive a-chain closes the group
    expect(byId.get("b1")!.prefix).toContain("├─");
    expect(byId.get("a1")!.prefix).toContain("└─");
    expect(byId.get("a2")!.prefix).not.toContain("├─");
    expect(byId.get("a2")!.prefix).not.toContain("└─");
    expect(byId.get("a2")!.prefix.length).toBeGreaterThan(0); // gutter continuation
  });

  it("orders the active-path sibling first at branch points", () => {
    const spec: [string, string | undefined, Event][] = [
      ["n0", undefined, userMsg("root")],
      ["a1", "n0", assistantMsg("first in file")],
      ["b1", "n0", assistantMsg("second in file")],
    ];
    const rows = buildBranchRows(summaries(spec), {
      mode: "all",
      leafId: "b1",
    });
    expect(rows[1]!.id).toBe("b1"); // active first despite later file order
    expect(rows[2]!.id).toBe("a1");
  });

  it("marks the leaf and the active path", () => {
    const rows = buildBranchRows(summaries(linearSpec(5)), {
      mode: "all",
      leafId: "n2",
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get("n2")!.isLeaf).toBe(true);
    expect(byId.get("n4")!.isLeaf).toBe(false);
    expect(byId.get("n1")!.isLeaf).toBe(false);
    expect(byId.get("n0")!.onActivePath).toBe(true);
    expect(byId.get("n3")!.onActivePath).toBe(false);
  });
});

describe("buildBranchRows filtering", () => {
  const withBookkeeping: [string, string | undefined, Event][] = [
    ["n0", undefined, userMsg("hello")],
    ["n1", "n0", { type: "pin", messageId: "x", pinned: true } as Event],
    ["n2", "n1", assistantMsg("world")],
    ["n3", "n2", { type: "tool_call", name: "bash", toolCallId: "t1", input: {} } as Event],
  ];

  it("default mode hides bookkeeping but shows tools", () => {
    const rows = buildBranchRows(summaries(withBookkeeping));
    const ids = rows.map((r) => r.id);
    expect(ids).not.toContain("n1");
    expect(ids).toContain("n3");
  });

  it("no-tools additionally hides tool rows", () => {
    const rows = buildBranchRows(summaries(withBookkeeping), {
      mode: "no-tools",
    });
    expect(rows.map((r) => r.id)).toEqual(["n0", "n2"]);
  });

  it("user-only keeps only user-category rows", () => {
    const rows = buildBranchRows(summaries(withBookkeeping), {
      mode: "user-only",
    });
    expect(rows.map((r) => r.id)).toEqual(["n0"]);
  });

  it("filtering re-compresses through hidden nodes", () => {
    // n0 visible, n1 hidden (bookkeeping), n2 visible — n2 must reattach flat.
    const rows = buildBranchRows(summaries(withBookkeeping), {
      mode: "no-tools",
    });
    const n2 = rows.find((r) => r.id === "n2")!;
    expect(n2.prefix).toBe("");
  });

  it("token search matches against label text", () => {
    const rows = buildBranchRows(summaries(linearSpec(4)), {
      mode: "all",
      query: "q2",
    });
    expect(rows.map((r) => r.id)).toEqual(["n2"]);
  });

  it("the leaf stays visible even when filtered out", () => {
    const rows = buildBranchRows(summaries(linearSpec(4)), {
      mode: "user-only",
      leafId: "n1",
    });
    // n1 is an assistant message — filtered out by mode but it is the leaf
    expect(rows.some((r) => r.id === "n1")).toBe(true);
  });

  it("folding hides the subtree but not the folded node", () => {
    const spec: [string, string | undefined, Event][] = [
      ["n0", undefined, userMsg("root")],
      ["a1", "n0", assistantMsg("branch a")],
      ["a2", "a1", userMsg("a child")],
      ["b1", "n0", assistantMsg("branch b")],
    ];
    const rows = buildBranchRows(summaries(spec), {
      mode: "all",
      foldedIds: new Set(["a1"]),
    });
    const ids = rows.map((r) => r.id);
    expect(ids).toContain("a1");
    expect(ids).not.toContain("a2");
    expect(ids).toContain("b1");
  });
});

describe("buildBranchRows corrupt-graph degradation", () => {
  it("orphans reattach as roots instead of vanishing", () => {
    const spec: [string, string | undefined, Event][] = [
      ["orphan", "missing-parent", userMsg("lost")],
      ["root", undefined, userMsg("here")],
    ];
    const rows = buildBranchRows(summaries(spec), { mode: "all" });
    expect(rows.map((r) => r.id).sort()).toEqual(["orphan", "root"]);
  });

  it("a cycle cannot hang the walk", () => {
    const spec: [string, string | undefined, Event][] = [
      ["x", "y", userMsg("x")],
      ["y", "x", userMsg("y")],
    ];
    const rows = buildBranchRows(summaries(spec), { mode: "all" });
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe("summarizeBranchEvent", () => {
  it("labels user and assistant messages with their text", () => {
    const u = summarizeBranchEvent(userMsg("  hello   world  "), "i", undefined, 0);
    expect(u.category).toBe("user");
    expect(u.text).toBe("hello world");
    const a = summarizeBranchEvent(assistantMsg("answer"), "i", undefined, 0);
    expect(a.category).toBe("assistant");
  });

  it("classifies user_bash as a user row with the command", () => {
    const s = summarizeBranchEvent(
      {
        type: "user_bash",
        command: "ls",
        output: "",
        exitCode: 0,
        cancelled: false,
        truncated: false,
      } as Event,
      "i",
      undefined,
      0,
    );
    expect(s.category).toBe("user");
    expect(s.text).toContain("ls");
  });

  it("caps long text with an ellipsis", () => {
    const long = summarizeBranchEvent(userMsg("x".repeat(300)), "i", undefined, 0);
    expect(long.text.length).toBeLessThanOrEqual(120);
    expect(long.text.endsWith("…")).toBe(true);
  });
});

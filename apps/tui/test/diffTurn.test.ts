import { describe, expect, it } from "vitest";
import { pathsMatch, turnTouchedPaths } from "../src/ui/app/commandHandlers.js";
import type { Row } from "../src/ui/state.js";

const user = (id: string): Row => ({ kind: "user", id, text: "hi" });
const edit = (id: string, input: unknown): Row => ({
  kind: "tool",
  tool: {
    id,
    name: "edit_file",
    inputSummary: "",
    category: "edit",
    target: "",
    status: "ok",
    input,
  },
});
const bash = (id: string): Row => ({
  kind: "tool",
  tool: {
    id,
    name: "bash",
    inputSummary: "",
    category: "bash",
    target: "",
    status: "ok",
    input: { command: "ls" },
  },
});

describe("turnTouchedPaths", () => {
  it("collects edit/write paths after the last user message only", () => {
    const rows: Row[] = [
      edit("t1", { path: "src/before.ts" }),
      user("u1"),
      bash("t2"),
      edit("t3", { path: "src/auth.ts" }),
      edit("t4", {
        patch: "*** Update File: src/multi.ts\n@@\n*** Add File: src/new.ts\n",
      }),
    ];
    expect(turnTouchedPaths(rows).sort()).toEqual(["src/auth.ts", "src/multi.ts", "src/new.ts"].sort());
  });
  it("empty when no user message or no edits", () => {
    expect(turnTouchedPaths([bash("t1")])).toEqual([]);
  });
});

describe("pathsMatch", () => {
  it("matches absolute tool paths against repo-relative diff paths", () => {
    expect(pathsMatch("/repo/src/auth.ts", "src/auth.ts")).toBe(true);
    expect(pathsMatch("src/auth.ts", "src/auth.ts")).toBe(true);
    expect(pathsMatch("./src/auth.ts", "src/auth.ts")).toBe(true);
    expect(pathsMatch("/repo/src/other.ts", "src/auth.ts")).toBe(false);
  });
});

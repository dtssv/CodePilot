import { describe, expect, it } from "vitest";

import { runCommand } from "../src/ui/commands.js";

const ctx = { controller: {} as never, cwd: "/tmp" };

describe("/cost, /usage and /tree commands", () => {
  it("parses the cost, usage and tree commands", () => {
    expect(runCommand("/cost", ctx)).toEqual({ kind: "show-cost" });
    expect(runCommand("/usage", ctx)).toEqual({ kind: "show-usage" });
    expect(runCommand("/tree", ctx)).toEqual({ kind: "show-tree" });
    expect(runCommand("/branch", ctx)).toEqual({ kind: "branch", index: undefined });
    expect(runCommand("/branch 3", ctx)).toEqual({ kind: "branch", index: 3 });
  });
});

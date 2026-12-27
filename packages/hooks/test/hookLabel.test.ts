// hookLabel provenance rendering: operator-facing attribution must survive
// missing provenance fields — a bare handler name tells you nothing about
// which config layer or plugin owns the hook that just blocked you.

import { describe, expect, it } from "vitest";

import { hookLabel } from "../src/hookEvents.js";

describe("hookLabel", () => {
  it("bare handler without provenance renders just the command", () => {
    expect(hookLabel({ command: "lint.sh" } as never)).toBe("lint.sh");
  });

  it("handler resolution prefers command then http then mcpTool then prompt then agent", () => {
    expect(hookLabel({ command: "c", http: "h" } as never)).toBe("c");
    expect(hookLabel({ http: "h", mcpTool: "m" } as never)).toBe("h");
    expect(hookLabel({ mcpTool: "m", prompt: "p" } as never)).toBe("m");
    expect(hookLabel({ prompt: "p", agent: "a" } as never)).toBe("p");
    expect(hookLabel({ agent: "a" } as never)).toBe("a");
    expect(hookLabel({} as never)).toBe("handler");
  });

  it("plugin provenance attributes the plugin name", () => {
    expect(
      hookLabel({
        command: "x",
        provenance: { kind: "plugin", name: "team-tools" },
      } as never),
    ).toBe("x [plugin team-tools]");
  });

  it("plugin provenance without a name degrades to unknown", () => {
    expect(hookLabel({ command: "x", provenance: { kind: "plugin" } } as never)).toBe("x [plugin unknown]");
  });

  it("config provenance attributes the layer", () => {
    expect(
      hookLabel({
        command: "x",
        provenance: { kind: "config", layer: "project" },
      } as never),
    ).toBe("x [config project]");
  });

  it("config provenance without a layer degrades to layer placeholder", () => {
    expect(hookLabel({ command: "x", provenance: { kind: "config" } } as never)).toBe("x [config layer]");
  });

  it("runtime provenance renders the runtime origin", () => {
    expect(hookLabel({ command: "x", provenance: { kind: "runtime" } } as never)).toBe("x [runtime]");
  });
});

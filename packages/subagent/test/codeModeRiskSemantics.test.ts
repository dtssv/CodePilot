import { describe, expect, it } from "vitest";
import { makeCodeModeTool } from "@codepilot/subagent/codeMode.js";

describe("code_mode risk semantics in the tool description", () => {
  it("sandbox active: the description claims sandboxed execution", () => {
    const tool = makeCodeModeTool(undefined, { sandboxActive: true });
    expect(tool.description).toContain("in a sandbox");
    expect(tool.description).not.toContain("WITHOUT OS sandbox isolation");
  });

  it("sandbox off: the description states arbitrary-execution authority instead of claiming a sandbox", () => {
    const tool = makeCodeModeTool(undefined, { sandboxActive: false });
    expect(tool.description).toContain("WITHOUT OS sandbox isolation");
    expect(tool.description).toContain("full authority of the user account");
    // The unconditional safe-sounding phrase must not survive — a bare
    // "in a sandbox" claim would misinform the model about execution risk.
    expect(tool.description).not.toMatch(/no TypeScript\) in a sandbox/);
  });

  it("default (host state unknown) uses the conservative sandboxed phrasing", () => {
    const tool = makeCodeModeTool();
    expect(tool.description).toContain("in a sandbox");
  });

  it("the rest of the helper documentation is identical across sandbox states", () => {
    const on = makeCodeModeTool(undefined, { sandboxActive: true }).description;
    const off = makeCodeModeTool(undefined, {
      sandboxActive: false,
    }).description;
    for (const fragment of ["readFile(path)", "tools.search/describe/call", "agents.start", "store(key, value)"]) {
      expect(on).toContain(fragment);
      expect(off).toContain(fragment);
    }
  });
});

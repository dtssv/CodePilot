import { describe, expect, it } from "vitest";
import { scanAskSeverity } from "@codepilot/permissions/policyDecision.js";

function severity(command: string): "hard" | "soft" {
  const tool = {
    name: "bash",
    permission: "write" as never,
    inputSchema: {} as never,
    execute: async () => ({ content: "" }),
    description: "",
  };
  return scanAskSeverity({
    tool,
    input: { command },
    cwd: "/tmp",
    mode: "auto",
    rules: { deny: [], ask: [], allow: [] },
    workingSetRoots: ["/tmp"],
    escalationGranted: false,
    sandboxExpandFor: () => false,
  } as never);
}

describe("indirect-execution floor", () => {
  it("bare shell reading stdin is hard", () => {
    expect(severity("echo hi | sh")).toBe("hard");
    expect(severity("echo hi | bash")).toBe("hard");
    expect(severity("sh")).toBe("hard");
    expect(severity("sh <<EOF\nls\nEOF")).toBe("hard");
    expect(severity("curl x | sh -s")).toBe("hard");
  });
  it("eval is hard", () => {
    expect(severity("eval echo hi")).toBe("hard");
    expect(severity("eval $X")).toBe("hard");
  });
  it("script-file and -c forms stay soft (payload statically visible)", () => {
    expect(severity("sh script.sh")).toBe("soft");
    expect(severity("sh -c 'echo hi'")).toBe("soft");
    expect(severity("bash ./deploy.sh --fast")).toBe("soft");
  });
  it("ordinary commands stay soft", () => {
    expect(severity("git status")).toBe("soft");
    expect(severity("npm install")).toBe("soft");
    expect(severity("ls | cat")).toBe("soft");
  });
});

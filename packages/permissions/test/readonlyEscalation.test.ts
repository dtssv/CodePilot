import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { PermissionEngine } from "../src/permissionEngine.js";

const bashTool = { name: "bash", permission: "execute" as const };
let cwd: string | undefined;
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  cwd = undefined;
});

function engineWith(strictReadModel: boolean): PermissionEngine {
  cwd = mkdtempSync(join(tmpdir(), "cp-readonly-esc-"));
  const engine = new PermissionEngine({ permissionMode: "ask" });
  engine.setSandbox(resolveSandbox({ mode: "workspace-write", strictReadModel }, cwd), cwd, { osEnforced: true });
  return engine;
}

describe("read-only proactive sandbox escalation", () => {
  it("runs a read-only command inside the open-read sandbox without prompting", () => {
    const engine = engineWith(false);
    const decision = engine.preflightDetailed(bashTool, {
      command: "ls -la",
      escalate_sandbox: true,
      justification: "inspect files",
    });
    expect(decision.decision).toBe("allow");
    expect(decision.provenance).toMatchObject({ kind: "read-only", detail: "command" });
  });

  it("keeps the escalation prompt for strict-read mode and non-read-only commands", () => {
    const strict = engineWith(true);
    expect(
      strict.preflightDetailed(bashTool, {
        command: "ls -la",
        escalate_sandbox: true,
        justification: "inspect files",
      }),
    ).toMatchObject({ decision: "ask", provenance: { kind: "escalation" } });
    expect(
      strict.preflightDetailed(bashTool, {
        command: "npm test",
        escalate_sandbox: true,
        justification: "needs network",
      }),
    ).toMatchObject({ decision: "ask", provenance: { kind: "escalation" } });
  });
});

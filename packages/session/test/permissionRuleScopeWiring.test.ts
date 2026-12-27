// End-to-end scope attribution: the composition root knows which config
// layer each rule came from (managed / user / repo), the engine threads it,
// and a rule-caused decision names the layer — the approval card's "scope
// of impact" answer, server-computed so no client reconstructs it.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSession } from "@codepilot/session/sessionUtils.js";
import { testUserConfigPath, testUserHome } from "../../../scripts/test-user-home.mjs";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(testUserConfigPath(), { force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-rulescope-"));
  dirs.push(d);
  return d;
}

const bashTool = { name: "bash", permission: "write" };

describe("permission rule-scope wiring", () => {
  it("a project-config ask rule attributes to project scope end-to-end", async () => {
    const dir = tmp();
    mkdirSync(join(dir, ".codepilot"), { recursive: true });
    writeFileSync(join(dir, ".codepilot", "config.json"), JSON.stringify({ permissions: { ask: ["bash(make *)"] } }));
    const session = await createSession({ cwd: dir, model: "mock-large" });
    const engine = (
      session as unknown as {
        permissionEngine: {
          preflightDetailed(tool: unknown, input: unknown): { provenance: Record<string, unknown> };
        };
      }
    ).permissionEngine;
    const r = engine.preflightDetailed(bashTool, { command: "make deploy" });
    expect(r.provenance).toMatchObject({
      kind: "ask-rule",
      ruleScope: "project",
    });
    await session.lifecycle.dispose();
  });

  it("a user-config deny rule attributes to user scope end-to-end", async () => {
    mkdirSync(join(testUserHome(), ".codepilot"), { recursive: true });
    writeFileSync(testUserConfigPath(), JSON.stringify({ permissions: { deny: ["bash(rm *)"] } }));
    const dir = tmp();
    const session = await createSession({ cwd: dir, model: "mock-large" });
    const engine = (
      session as unknown as {
        permissionEngine: {
          preflightDetailed(tool: unknown, input: unknown): { provenance: Record<string, unknown> };
        };
      }
    ).permissionEngine;
    const r = engine.preflightDetailed(bashTool, { command: "rm -rf /tmp/xx" });
    expect(r.provenance).toMatchObject({
      kind: "deny-rule",
      ruleScope: "user",
    });
    await session.lifecycle.dispose();
  });

  it("a session always-grant attributes to session scope", async () => {
    const dir = tmp();
    // ask mode: in the default auto mode writes allow by mode-default and
    // the session grant never becomes the deciding cause — attribution would
    // correctly be absent, measuring nothing.
    // sandbox off too: an active sandbox auto-allows confined bash before
    // the default-ask the grant exists to settle — the grant must be the
    // deciding cause for attribution to exist at all.
    const session = await createSession({
      cwd: dir,
      model: "mock-large",
      config: { permissionMode: "ask", sandbox: { mode: "off" } },
    });
    const engine = (
      session as unknown as {
        permissionEngine: {
          addSessionRule(rule: string, effect: string): void;
          preflightDetailed(tool: unknown, input: unknown): { decision: string; provenance: Record<string, unknown> };
        };
      }
    ).permissionEngine;
    engine.addSessionRule("bash(make *)", "allow");
    const r = engine.preflightDetailed(bashTool, { command: "make deploy" });
    expect(r.decision).toBe("allow");
    expect(r.provenance.ruleScope).toBe("session");
    await session.lifecycle.dispose();
  });
});

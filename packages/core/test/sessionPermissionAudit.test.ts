import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { Session } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { buildToolInvocationLedger } from "@codepilot/session-store/invocationLedger.js";
import { readPersistedEvents, textTurn, toolCallTurn, ScriptedChatProvider } from "./helpers/sessionTestkit.js";

describe("session permission audit persistence", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (session) rmSync(sessionPath(session.id), { force: true });
    if (dir) {
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists the decision row and rebuilds it into the invocation ledger", async () => {
    dir = mkdtempSync(join(tmpdir(), "session-permission-audit-"));
    session = new Session(`test_perm_audit_${randomUUID().slice(0, 8)}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "ask",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock",
      provider: new ScriptedChatProvider([
        toolCallTurn({
          id: "tc_perm",
          name: "bash",
          input: { command: "npm test" },
        }),
        textTurn("done"),
      ]),
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    expect(await session.turns.prompt("run")).toBe("started");
    await session.lifecycle.waitUntilIdle();

    const events = readPersistedEvents(session.id);
    const audit = events.find((e) => e.type === "permission_decision");
    expect(audit).toMatchObject({
      type: "permission_decision",
      invocationId: "tc_perm",
      toolCallId: "tc_perm",
      tool: "bash",
      decision: "deny",
      source: "headless",
      scope: "once",
    });
    expect(JSON.stringify(audit)).not.toContain("npm test");

    const row = buildToolInvocationLedger(events).find((e) => e.invocationId === "tc_perm");
    expect(row?.permission).toMatchObject({
      decision: "deny",
      source: "headless",
      scope: "once",
    });
  });
});

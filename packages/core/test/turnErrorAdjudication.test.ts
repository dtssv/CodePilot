// TurnError adjudication wiring at the agent-loop integration point: a
// configured hook chain can tighten a retry into an end and loosen a kernel
// end into a bounded retry. Chain semantics themselves are unit-tested in
// the hooks package; these tests pin the kernel envelope: content_policy
// refusal, the hard extra-retry ceiling, and the no-hooks fast path.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { ScriptedChatProvider, textTurn, errorTurn } from "./helpers/sessionTestkit.js";
import { writeHookScript } from "./helpers/hookScript.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  dir = "";
});

function hookScript(name: string, json: string): string {
  return writeHookScript(dir, name, `#!/bin/sh\ncat >/dev/null\necho '${json}'\nexit 0\n`).command;
}

function makeDeps(
  provider: ScriptedChatProvider,
  hooks: HookEngine | undefined,
  turnRetries = 2,
): AgentDeps {
  const tools = new ToolRegistry();
  tools.register({
    name: "read_file",
    description: "mock",
    inputSchema: z.object({ path: z.string() }),
    permission: "read" as const,
    async execute() {
      return { content: "ok" };
    },
  });
  return {
    provider,
    tools,
    ...(hooks ? { hooks } : {}),
    artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "anthropic", turnRetries },
    cwd: dir,
    maxTurns: 2,
  } as AgentDeps;
}

function engineWith(entries: Array<{ matcher: string; command: string }>): HookEngine {
  const h = new HookEngine({ TurnError: entries }, dir);
  h.setTrustInert();
  return h;
}

describe("TurnError adjudication at the agent loop", () => {
  it("a hook chain can tighten a transient retry into an end", async () => {
    dir = mkdtempSync(join(tmpdir(), "turnerr-tighten-"));
    const provider = new ScriptedChatProvider([
      errorTurn("socket hang up (ECONNRESET)"),
      textTurn("recovered"),
    ]);
    const hooks = engineWith([
      { matcher: "*", command: hookScript("end.sh", '{"decision":"end","reason":"cost cap"}') },
    ]);
    const warnings: string[] = [];
    hooks.onWarning = (m) => warnings.push(m);
    const result = await runAgent({ history: [], userText: "go" }, makeDeps(provider, hooks));
    // The chain ended the turn after the first failure: the second scripted
    // attempt is never consumed.
    expect(provider.calls.length).toBe(1);
    expect(result).toBeDefined();
  });

  it("without hooks the kernel retries a transient failure as before", async () => {
    dir = mkdtempSync(join(tmpdir(), "turnerr-plain-"));
    const provider = new ScriptedChatProvider([
      errorTurn("socket hang up (ECONNRESET)"),
      textTurn("recovered"),
    ]);
    await runAgent({ history: [], userText: "go" }, makeDeps(provider, undefined));
    expect(provider.calls.length).toBe(2);
  });

  it("a hook chain can loosen a kernel end into a retry within the ceiling", async () => {
    dir = mkdtempSync(join(tmpdir(), "turnerr-loosen-"));
    // turnRetries is 1: the very first failure already exhausts the kernel
    // cap, so only the chain's retry saves the turn.
    const provider = new ScriptedChatProvider([
      errorTurn("socket hang up (ECONNRESET)"),
      textTurn("recovered"),
    ]);
    const hooks = engineWith([
      { matcher: "*", command: hookScript("re.sh", '{"decision":"retry","delayMs":1}') },
    ]);
    await runAgent({ history: [], userText: "go" }, makeDeps(provider, hooks, 1));
    expect(provider.calls.length).toBe(2);
  });

  it("the hard ceiling stops a chain that always retries", async () => {
    dir = mkdtempSync(join(tmpdir(), "turnerr-ceiling-"));
    // Every attempt fails transiently; the chain always says retry. With
    // turnRetries 1 and the extra cap of 3, attempts stop at 4 total.
    const provider = new ScriptedChatProvider(
      Array.from({ length: 10 }, () => errorTurn("socket hang up (ECONNRESET)")),
    );
    const hooks = engineWith([
      { matcher: "*", command: hookScript("always.sh", '{"decision":"retry","delayMs":1}') },
    ]);
    const warnings: string[] = [];
    hooks.onWarning = (m) => warnings.push(m);
    await runAgent({ history: [], userText: "go" }, makeDeps(provider, hooks, 1));
    expect(provider.calls.length).toBeLessThanOrEqual(5);
    expect(warnings.some((w) => w.includes("hard retry ceiling"))).toBe(true);
  }, 30_000);

  it("content_policy ends are final even when the chain says retry", async () => {
    dir = mkdtempSync(join(tmpdir(), "turnerr-policy-"));
    const provider = new ScriptedChatProvider([
      errorTurn("content_policy violation: request blocked by safety filter"),
      textTurn("recovered"),
    ]);
    const hooks = engineWith([
      { matcher: "*", command: hookScript("cp.sh", '{"decision":"retry","delayMs":1}') },
    ]);
    const warnings: string[] = [];
    hooks.onWarning = (m) => warnings.push(m);
    await runAgent({ history: [], userText: "go" }, makeDeps(provider, hooks));
    expect(provider.calls.length).toBe(1);
    expect(warnings.some((w) => w.includes("content_policy"))).toBe(true);
  });
});

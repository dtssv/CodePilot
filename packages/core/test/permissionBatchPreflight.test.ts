// Batched permission preflight: every still-pending ask in a sealed tool batch
// is raised together, and each approved call can start without waiting for the
// rest of the batch's approval decisions.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { PermissionResolution } from "@codepilot/contracts/permissions.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

class TwoBashThenDone implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls = 0;
  async *stream(_opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls++;
    if (this.calls === 1) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { id: "tc1", name: "bash", input: { command: "npm test" } },
      } as StreamEvent;
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { id: "tc2", name: "bash", input: { command: "npm build" } },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for condition");
}

let cwd: string;
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

describe("batched permission preflight", () => {
  it("raises all batch approvals together and starts each call after its own approval", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-permbatch-"));
    const ran: string[] = [];
    const tools = new ToolRegistry();
    tools.register({
      name: "bash",
      description: "run a shell command",
      inputSchema: z.object({ command: z.string() }),
      permission: "execute" as const,
      async execute(input: { command: string }) {
        ran.push(input.command);
        return { content: `ran: ${input.command}` };
      },
    });

    const starts: string[] = [];
    const first = deferred<PermissionResolution>();
    const second = deferred<PermissionResolution>();
    const deps: AgentDeps = {
      provider: new TwoBashThenDone(),
      tools,
      artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "ask" }),
      redactText: redactSecrets,
      config: { model: "m", permissionMode: "ask" } as never,
      cwd,
      onPermissionRequest: (req) => {
        starts.push(req.requestId);
        return starts.length === 1 ? first.promise : second.promise;
      },
    };

    const run = runAgent({ history: [], userText: "go" }, deps);
    await waitFor(() => starts.length === 2);
    expect(ran).toEqual([]);

    first.resolve("allow");
    await waitFor(() => ran.length === 1);
    expect(ran).toEqual(["npm test"]);

    second.resolve("allow");
    const result = await run;
    expect(ran).toEqual(["npm test", "npm build"]);

    const decisions = result.events.filter(
      (e): e is Extract<Event, { type: "permission_decision" }> => e.type === "permission_decision",
    );
    expect(decisions).toHaveLength(2);
    expect(decisions.map((d) => d.toolCallId).sort()).toEqual(["tc1", "tc2"]);
    expect(new Set(decisions.map((d) => d.requestId))).toEqual(new Set(starts.map((requestId) => requestId)));
    expect(decisions.every((d) => d.decision === "allow" && d.source === "user")).toBe(true);
  });
});

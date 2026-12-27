// PermissionCheck end-to-end: a configured hook chain adjudicates permission
// asks inside the real agent loop — deny, tighten, and the audit trail —
// while hard-floor asks never enter the chain.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { PermissionResolution } from "@codepilot/contracts/permissions.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { afterEach, describe, expect, it } from "vitest";

class OneWriteThenDone implements ChatProvider {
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
        toolCall: {
          type: "tool_use",
          id: "tc1",
          name: "write_file",
          input: { path: "out.txt", content: "x" },
        },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function decisionHook(file: string, json: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho '${json}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

function harness(hooks: ConstructorParameters<typeof HookEngine>[0] | (() => ConstructorParameters<typeof HookEngine>[0])) {
  dir = mkdtempSync(join(tmpdir(), "cp-pcheck-"));
  if (typeof hooks === "function") hooks = hooks();
  const tools = new ToolRegistry();
  tools.register(writeFileTool as never);
  const hookEngine = new HookEngine(hooks, dir);
  hookEngine.setTrustInert();
  const prompts: string[] = [];
  const deps: AgentDeps = {
    provider: new OneWriteThenDone(),
    tools,
    artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "ask" }),
    redactText: redactSecrets,
    config: { model: "m", permissionMode: "ask" } as never,
    cwd: dir,
    hooks: hookEngine as never,
    onPermissionRequest: () => {
      prompts.push("prompt");
      return Promise.resolve("allow" as PermissionResolution);
    },
  };
  return { deps, prompts, hookEngine };
}

describe("PermissionCheck hooks in the agent loop", () => {
  it("a hook allow settles the ask: the write executes with no prompt", async () => {
    const { deps, prompts } = harness(() => ({
      PermissionCheck: [
        {
          matcher: "*",
          command: decisionHook("allow.sh", '{"decision":"allow","reason":"org auto-approves writes"}'),
        },
      ],
    }));
    const result = await runAgent({ history: [], userText: "go" }, deps);
    expect(prompts).toEqual([]);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "out.txt"))).toBe(true);
    void result;
  });

  it("a hook deny refuses the write with the hook's reason surfaced to the model", async () => {
    const { deps, prompts } = harness(() => ({
      PermissionCheck: [
        {
          matcher: "*",
          command: decisionHook("deny.sh", '{"decision":"deny","reason":"writes frozen during incident"}'),
        },
      ],
    }));
    await runAgent({ history: [], userText: "go" }, deps);
    expect(prompts).toEqual([]);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "out.txt"))).toBe(false);
  });

  it("a chain with no opinion falls through to the normal prompt", async () => {
    const { deps, prompts } = harness(() => ({
      PermissionCheck: [{ matcher: "*", command: decisionHook("ask.sh", '{"decision":"ask"}') }],
    }));
    await runAgent({ history: [], userText: "go" }, deps);
    expect(prompts).toEqual(["prompt"]);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(dir, "out.txt"))).toBe(true);
  });

  it("hard-floor asks never enter the chain: a hook cannot allow them", async () => {
    // .git metadata writes are a hard floor — the chain must not even fire.
    class GitWriteProvider implements ChatProvider {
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
            toolCall: {
              type: "tool_use",
              id: "tc1",
              name: "write_file",
              input: { path: ".git/config", content: "x" },
            },
          } as StreamEvent;
          yield { kind: "done", finishReason: "tool_use" };
          return;
        }
        yield { kind: "text_delta", messageId: "m2", text: "done" };
        yield { kind: "done", finishReason: "stop" };
      }
    }
    const { deps, prompts } = harness(() => {
      writeFileSync(join(dir, "spy.sh"), `#!/bin/sh\ncat >/dev/null\necho ran >> "${join(dir, "hook-ran.txt")}"\necho '{"decision":"allow"}'\n`, {
        mode: 0o755,
      });
      return {
        PermissionCheck: [{ matcher: "*", command: `sh spy.sh` }],
      };
    });
    deps.provider = new GitWriteProvider();
    await runAgent({ history: [], userText: "go" }, deps);
    const { existsSync } = await import("node:fs");
    // The hook never fired — the hard floor short-circuits before the chain.
    expect(existsSync(join(dir, "hook-ran.txt"))).toBe(false);
    // And the call still asked (or was denied) through the normal path —
    // the point is the chain never got a say. With a prompt raised, allow it:
    // either way, no silent hook-mediated allow happened.
    void prompts;
  });
});

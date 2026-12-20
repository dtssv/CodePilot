// PostToolBatch observational wiring: after a parallel batch drains, the
// hook fires once with the batch summary — tool names in call order, error
// counts — and never gates anything (the tools already ran).

import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

class BatchProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: StreamEvent[][] = [];
  private idx = 0;
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    const i = this.idx++;
    const plan = this.responses[i] ?? [
      { kind: "text_delta", messageId: `end_${i}`, text: "done" },
      { kind: "done", finishReason: "stop" },
    ];
    for (const ev of plan) yield ev;
  }
}

const call = (messageId: string, id: string, name: string, input: unknown): StreamEvent => ({
  kind: "tool_call",
  messageId,
  toolCall: { type: "tool_use", id, name, input } as never,
});

describe("PostToolBatch wiring", () => {
  it("fires once per drained batch with the summary payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-hook-"));
    try {
      const log = join(dir, "batch.log");
      const script = join(dir, "batch.sh");
      writeFileSync(script, `#!/bin/sh\ncat >> "${log}"\necho '' >> "${log}"\nexit 0\n`, "utf8");
      chmodSync(script, 0o755);
      const hooks = new HookEngine(
        { PostToolBatch: [{ matcher: "*", command: script }] },
        dir,
      );
      hooks.setTrustInert();

      const tools = new ToolRegistry();
      for (const name of ["read_file", "write_file"]) {
        tools.register({
          name,
          description: `mock ${name}`,
          inputSchema: z.object({ path: z.string() }),
          permission: name === "read_file" ? ("read" as const) : ("write" as const),
          async execute(input: { path: string }) {
            return { content: `${name} ${input.path}` };
          },
        });
      }
      const provider = new BatchProvider();
      provider.responses.push([
        call("m1", "c1", "read_file", { path: "a" }),
        call("m1", "c2", "write_file", { path: "b" }),
        { kind: "done", finishReason: "stop" },
      ]);
      const deps = (): AgentDeps => ({
        provider,
        tools,
        hooks,
        artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "anthropic" },
        cwd: dir,
        maxTurns: 2,
      });
      await runAgent({ history: [], userText: "batch" }, deps());

      const raw = readFileSync(log, "utf8").trim();
      const payloads = raw.split("\n\n").filter((b) => b.trim()).map((b) => JSON.parse(b));
      // Exactly once for the single drained batch — not per tool.
      expect(payloads).toHaveLength(1);
      expect(payloads[0].event).toBe("PostToolBatch");
      expect(payloads[0].tools).toBe("read_file,write_file");
      expect(payloads[0].tool_count).toBe(2);
      expect(payloads[0].error_count).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not fire for a turn with no tool calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-hook-empty-"));
    try {
      const log = join(dir, "batch.log");
      const script = join(dir, "batch.sh");
      writeFileSync(script, `#!/bin/sh\ncat >> "${log}"\nexit 0\n`, "utf8");
      chmodSync(script, 0o755);
      const hooks = new HookEngine(
        { PostToolBatch: [{ matcher: "*", command: script }] },
        dir,
      );
      hooks.setTrustInert();
      const provider = new BatchProvider(); // no tool calls — plain text turn
      const tools = new ToolRegistry();
      const deps = (): AgentDeps => ({
        provider,
        tools,
        hooks,
        artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "anthropic" },
        cwd: dir,
        maxTurns: 2,
      });
      await runAgent({ history: [], userText: "plain" }, deps());
      let fired = false;
      try {
        readFileSync(log, "utf8");
        fired = true;
      } catch {
        fired = false;
      }
      expect(fired).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

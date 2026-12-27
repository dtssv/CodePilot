// Batch failure semantics end-to-end: when one write/execute call in a batch
// fails, still-pending exclusives are cancelled before running — the model
// must see the root failure and the never-started stub as distinct outcomes,
// with retry semantics that match what actually happened.

import { describe, expect, it } from "vitest";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { runAgent } from "@codepilot/agentloop/agent.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { Event } from "../src/types.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

class BatchProvider implements ChatProvider {
  readonly name = "mock";
  defaultModel = "mock-large";
  smallModel = "mock-small";
  responses: StreamEvent[][] = [];
  calls: StreamChatOptions[] = [];
  private idx = 0;
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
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

function makeDeps(cwd: string, provider: ChatProvider, executed: string[]): () => AgentDeps {
  const tools = new ToolRegistry();
  // Stands in for edit_file: the search anchor is missing, so the call fails
  // with a real execution failure (the root failure of the batch).
  tools.register({
    name: "edit_file",
    description: "mock edit tool whose search anchor misses",
    inputSchema: z.object({ path: z.string() }),
    permission: "write" as const,
    async execute(input: { path: string }) {
      executed.push(`edit:${input.path}`);
      return {
        content: `search text not found in ${input.path}`,
        isError: true,
        error: {
          code: "search_miss",
          retryable: false,
          origin: "tool" as const,
        },
      };
    },
  });
  // An independent write the model batched after the edit. It must never
  // start once the edit fails — and its result must say so honestly.
  tools.register({
    name: "write_file",
    description: "mock independent write tool",
    inputSchema: z.object({ path: z.string() }),
    permission: "write" as const,
    async execute(input: { path: string }) {
      executed.push(`write:${input.path}`);
      return { content: `wrote ${input.path}` };
    },
  });
  // A parallel-safe read in the same batch: never implicated.
  tools.register({
    name: "read_file",
    description: "mock read tool",
    inputSchema: z.object({ path: z.string() }),
    permission: "read" as const,
    async execute(input: { path: string }) {
      executed.push(`read:${input.path}`);
      return { content: `contents of ${input.path}` };
    },
  });
  const artifacts = new ArtifactStore(join(cwd, ".codepilot", "artifacts"));
  const permissions = new PermissionEngine({ permissionMode: "auto-edit" });
  return () => ({
    provider,
    tools,
    artifacts,
    permissions,
    redactText: redactSecrets,
    config: { provider: "anthropic" },
    cwd,
    maxTurns: 3,
  });
}

describe("batch failure semantics", () => {
  it("distinguishes the root failure from never-started batch siblings end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-sem-"));
    try {
      const provider = new BatchProvider();
      const executed: string[] = [];
      provider.responses.push([
        call("m1", "c_edit", "edit_file", { path: "a.ts" }),
        call("m1", "c_write", "write_file", { path: "b.ts" }),
        call("m1", "c_read", "read_file", { path: "c.ts" }),
        { kind: "done", finishReason: "stop" },
      ]);
      const r = await runAgent({ history: [], userText: "batch writes" }, makeDeps(dir, provider, executed)());
      const events: Event[] = r.events;
      const results = events.filter((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result");
      const byId = new Map(results.map((r) => [r.toolCallId, r]));

      // Root failure: the edit ran and failed with its real outcome — the
      // actual search-miss text, never the never-started stub wording.
      const root = byId.get("c_edit")!;
      expect(root.isError).toBe(true);
      expect(root.content).toContain("search text not found");
      expect(root.content).not.toContain("never started");
      expect(root.error?.code).not.toBe("superseded");

      // The batched independent write never started: its result is explicit
      // about having no effect, uses a distinct code, and stays retryable —
      // re-issuing a never-started call is safe, unlike the root failure.
      const sibling = byId.get("c_write")!;
      expect(sibling.isError).toBe(true);
      expect(sibling.content).toContain("never started");
      expect(sibling.content).toContain("no effect");
      expect(sibling.error?.code).toBe("superseded");
      expect(sibling.error?.retryable).toBe(true);
      expect(executed).not.toContain("write:b.ts");

      // The parallel-safe read is never implicated by the write failure.
      expect(byId.get("c_read")!.isError).not.toBe(true);
      expect(executed).toContain("read:c.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a validation failure does not cancel independent batched writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "batch-sem-val-"));
    try {
      const provider = new BatchProvider();
      const executed: string[] = [];
      provider.responses.push([
        // Missing the required `path` — input validation fails before the
        // tool body runs, so nothing about the workspace changed.
        call("m1", "c_bad", "edit_file", {}),
        call("m1", "c_write", "write_file", { path: "b.ts" }),
        { kind: "done", finishReason: "stop" },
      ]);
      const r = await runAgent({ history: [], userText: "batch writes" }, makeDeps(dir, provider, executed)());
      const events: Event[] = r.events;
      const results = events.filter((e): e is Extract<Event, { type: "tool_result" }> => e.type === "tool_result");
      const byId = new Map(results.map((r) => [r.toolCallId, r]));

      const root = byId.get("c_bad")!;
      expect(root.isError).toBe(true);
      expect(root.error?.code).toBe("validation_failed");

      // The independent write runs for real: a call that never executed
      // cannot have left state behind, so there is nothing to protect the
      // sibling from.
      const sibling = byId.get("c_write")!;
      expect(sibling.isError).not.toBe(true);
      expect(sibling.error?.code).not.toBe("superseded");
      expect(executed).toContain("write:b.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

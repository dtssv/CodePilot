// Permission pre-adjudication: for single-path write tools the permission
// prompt rises while the content is still streaming, and the seal adopts the
// outcome — unless the sealed path differs from the prechecked one, in which
// case the outcome is discarded and the call is resolved fresh (fail-closed).

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { PermissionResolution } from "@codepilot/contracts/permissions.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import { writeFileTool } from "@codepilot/tools/write_file.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for condition");
}

/** Streams input fragments for one tool call, parks on `gate` before sealing
 * so the test can observe what happened mid-stream, then seals and finishes. */
class FragmentStreamProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls = 0;
  constructor(
    private readonly toolName: string,
    private readonly fragments: string[],
    private readonly toolInput: Record<string, unknown>,
    private readonly gate: { promise: Promise<void> },
  ) {}
  async *stream(_opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls++;
    if (this.calls === 1) {
      for (const partialJson of this.fragments) {
        yield {
          kind: "tool_input_delta",
          messageId: "m1",
          toolCallId: "tc1",
          toolName: this.toolName,
          partialJson,
        } as StreamEvent;
      }
      await this.gate.promise;
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: { type: "tool_use", id: "tc1", name: this.toolName, input: this.toolInput },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

let cwd: string;
afterEach(() => {
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

interface Harness {
  requests: Array<{ input: unknown; reason: string }>;
  resolutions: Array<{ promise: Promise<PermissionResolution>; resolve(v: PermissionResolution): void }>;
  gate: { promise: Promise<void>; resolve(v: void): void };
  run: Promise<unknown>;
}

function harness(
  toolName: string,
  fragments: string[],
  toolInput: Record<string, unknown>,
  register: (tools: ToolRegistry) => void,
): Harness {
  cwd = mkdtempSync(join(tmpdir(), "cp-preperm-"));
  const gate = deferred<void>();
  const provider = new FragmentStreamProvider(toolName, fragments, toolInput, gate);
  const tools = new ToolRegistry();
  register(tools);
  const requests: Harness["requests"] = [];
  const resolutions: Harness["resolutions"] = [];
  const deps: AgentDeps = {
    provider,
    tools,
    artifacts: new ArtifactStore(join(cwd, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "ask" }),
    redactText: redactSecrets,
    config: { model: "m", permissionMode: "ask" } as never,
    cwd,
    onPermissionRequest: (req) => {
      requests.push({ input: req.input, reason: req.reason });
      const d = deferred<PermissionResolution>();
      resolutions.push(d);
      return d.promise;
    },
  };
  return { requests, resolutions, gate, run: runAgent({ history: [], userText: "go" }, deps) };
}

const writeInput = { path: "out.txt", content: "hello world" };

/** Split the wire JSON so the path string closes in the first fragment. */
function pathFirstFragments(json: string): string[] {
  const closeAt = json.indexOf('",') + 1;
  return [json.slice(0, closeAt), json.slice(closeAt)];
}

describe("permission pre-adjudication during input streaming", () => {
  it("raises the approval while content is still streaming and adopts it at seal", async () => {
    const h = harness(
      "write_file",
      pathFirstFragments(JSON.stringify(writeInput)),
      writeInput,
      (tools) => tools.register(writeFileTool as never),
    );

    await waitFor(() => h.requests.length === 1);
    // The prompt rose before the seal, carrying the generating-content notice
    // rather than a misleading partial preview.
    expect(h.requests[0]!.reason).toContain("still being generated");
    expect((h.requests[0]!.input as { path?: string }).path).toBe("out.txt");

    h.resolutions[0]!.resolve("allow");
    h.gate.resolve();
    await h.run;

    // Adopted, not re-raised: exactly one prompt for the whole call.
    expect(h.requests.length).toBe(1);
    expect(existsSync(join(cwd, "out.txt"))).toBe(true);
  });

  it("duplicate-key path mismatch discards the precheck and resolves fresh at seal", async () => {
    // The wire stream carries a first path the sealed parse will not keep:
    // JSON.parse keeps the last duplicate key, the stream tracker closed the
    // first. The precheck adjudicates a.txt; the seal must not adopt it.
    const wire = '{"path":"a.txt","content":"x","path":"b.txt"}';
    const input = { path: "b.txt", content: "x" };
    const h = harness("write_file", pathFirstFragments(wire), input, (tools) =>
      tools.register(writeFileTool as never),
    );

    await waitFor(() => h.requests.length === 1);
    expect((h.requests[0]!.input as { path?: string }).path).toBe("a.txt");
    h.resolutions[0]!.resolve("allow");
    h.gate.resolve();

    await waitFor(() => h.requests.length === 2);
    expect((h.requests[1]!.input as { path?: string }).path).toBe("b.txt");
    h.resolutions[1]!.resolve("allow");
    await h.run;

    expect(h.requests.length).toBe(2);
    expect(existsSync(join(cwd, "b.txt"))).toBe(true);
    expect(existsSync(join(cwd, "a.txt"))).toBe(false);
  });

  it("never fires for tools outside the single-path write set", async () => {
    const command = `npm test -- ${"pad".repeat(80)}`;
    const json = JSON.stringify({ command });
    const half = Math.floor(json.length / 2);
    const h = harness(
      "bash",
      [json.slice(0, half), json.slice(half)],
      { command },
      (tools) => {
        // A write-permission stand-in keeps the harness free of shell execution;
        // eligibility comes from the declarative permission domain, not the tier.
        tools.register({
          name: "bash",
          description: "run a shell command",
          inputSchema: z.object({ command: z.string() }),
          permission: "execute" as const,
          async execute() {
            return { content: "ok" };
          },
        });
      },
    );

    // Mid-stream silence: parked before the seal, no prompt may rise for bash.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(h.requests.length).toBe(0);

    h.gate.resolve();
    await waitFor(() => h.requests.length === 1);
    h.resolutions[0]!.resolve("allow");
    await h.run;
    expect(h.requests.length).toBe(1);
  });

  it("uses the tool-declared target field rather than a tool-name list", async () => {
    const input = { target_path: "out.txt", content: "hello world" };
    let ran = false;
    const h = harness(
      "custom_write",
      pathFirstFragments(JSON.stringify(input)),
      input,
      (tools) => {
        tools.register({
          name: "custom_write",
          description: "write one declared target",
          inputSchema: z.object({ target_path: z.string(), content: z.string() }),
          permission: "write" as const,
          permissionDomain: { kind: "path" as const, inputField: "target_path", streamingPrecheck: true as const },
          async execute() {
            ran = true;
            return { content: "ok" };
          },
        });
      },
    );

    await waitFor(() => h.requests.length === 1);
    expect((h.requests[0]!.input as { target_path?: string }).target_path).toBe("out.txt");
    h.resolutions[0]!.resolve("allow");
    h.gate.resolve();
    await h.run;

    expect(h.requests.length).toBe(1);
    expect(ran).toBe(true);
  });
});

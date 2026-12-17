import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { streamOnce } from "@codepilot/agentloop/streamOnce.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type {
  ChatProvider,
  ProviderMessage,
  StreamChatOptions,
  StreamEvent,
} from "@codepilot/contracts/chatProvider.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

// Captures the options a single provider.stream() call receives.
class CaptureProvider implements ChatProvider {
  readonly name = "openai";
  defaultModel = "m";
  smallModel = "m";
  last: StreamChatOptions | null = null;
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.last = opts;
    yield { kind: "done", finishReason: "stop" };
  }
}

describe("streamOnce responseFormat passthrough", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  function baseDeps(provider: ChatProvider, extra: Partial<AgentDeps>): AgentDeps {
    dir = mkdtempSync(join(tmpdir(), "streamonce-"));
    return {
      provider,
      tools: new ToolRegistry(),
      artifacts: new ArtifactStore(join(dir, "artifacts")),
      permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
      redactText: redactSecrets,
      config: { provider: "openai", model: "gpt-4o" },
      cwd: dir,
      ...extra,
    };
  }

  const messages: ProviderMessage[] = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
  ];

  it("forwards deps.responseFormat to the provider", async () => {
    const provider = new CaptureProvider();
    const deps = baseDeps(provider, {
      responseFormat: {
        name: "subagent_result",
        schema: { type: "object", properties: { answer: { type: "string" } } },
        strict: false,
      },
    });
    for await (const _ of streamOnce(provider, deps, messages, [], "mid")) void _;
    expect(provider.last?.responseFormat).toEqual({
      name: "subagent_result",
      schema: { type: "object", properties: { answer: { type: "string" } } },
      strict: false,
    });
  });

  it("omits responseFormat when deps does not set it", async () => {
    const provider = new CaptureProvider();
    const deps = baseDeps(provider, {});
    for await (const _ of streamOnce(provider, deps, messages, [], "mid")) void _;
    expect(provider.last?.responseFormat).toBeUndefined();
  });
});

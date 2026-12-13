// The input-side oracle is only worth its golden if it actually detects drift:
// a fingerprint insensitive to composition changes would pass trivially. These
// mutations mirror the regression classes the oracle exists to catch.

import { describe, expect, it } from "vitest";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { fingerprintProviderCalls } from "./helpers/goldenReplay.js";

function baseRequest(): StreamChatOptions {
  return {
    model: "mock",
    systemPrompt: "sys",
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
    ],
    tools: [
      { name: "read_file", description: "d", parameters: {} },
      { name: "write_file", description: "d", parameters: {} },
    ],
  } as unknown as StreamChatOptions;
}

describe("provider input fingerprint sensitivity", () => {
  it("is stable for identical requests", () => {
    const a = fingerprintProviderCalls([baseRequest()]);
    const b = fingerprintProviderCalls([baseRequest()]);
    expect(a).toEqual(b);
  });

  it("detects tool-set drift", () => {
    const mutated = baseRequest();
    mutated.tools = [...mutated.tools!, { name: "bash", description: "d", parameters: {} } as never];
    expect(fingerprintProviderCalls([mutated])).not.toEqual(fingerprintProviderCalls([baseRequest()]));
  });

  it("detects message-ordering drift", () => {
    const mutated = baseRequest();
    mutated.messages = [
      { role: "user", content: [{ type: "text", text: "injected first" }] },
      ...mutated.messages,
    ] as never;
    expect(fingerprintProviderCalls([mutated])).not.toEqual(fingerprintProviderCalls([baseRequest()]));
  });

  it("detects system-prompt drift", () => {
    const mutated = baseRequest();
    mutated.systemPrompt = "sys but different";
    expect(fingerprintProviderCalls([mutated])).not.toEqual(fingerprintProviderCalls([baseRequest()]));
  });

  it("ignores object key ordering (wire-insignificant)", () => {
    const mutated = baseRequest();
    mutated.messages = [
      { content: mutated.messages[0]!.content, role: "user" } as never,
    ];
    expect(fingerprintProviderCalls([mutated])).toEqual(fingerprintProviderCalls([baseRequest()]));
  });

  it("normalizes embedded wall-clock timestamps", () => {
    const mutated = baseRequest();
    mutated.messages = [
      { role: "user", content: [{ type: "text", text: "now: 2026-01-01T00:00:00Z mode" }] },
    ] as never;
    const other = baseRequest();
    other.messages = [
      { role: "user", content: [{ type: "text", text: "now: 2099-12-31T23:59:59Z mode" }] },
    ] as never;
    expect(fingerprintProviderCalls([mutated])).toEqual(fingerprintProviderCalls([other]));
  });
});

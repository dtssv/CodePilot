// Provider-request inspection keeps replay diagnostics aligned with the exact
// StreamChatOptions channel inventory: wire-visible fields are exportable,
// host-only callbacks never leak into the reconstructed request.

import { describe, expect, it } from "vitest";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import {
  buildProviderRequestExport,
  fingerprintProviderRequestComponents,
  inspectProviderRequests,
  snapshotProviderRequestWire,
} from "@codepilot/providers/requestInspection.js";

function providerCall(): StreamChatOptions {
  return {
    model: "test-model",
    messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ],
    tools: [
      {
        name: "read_file",
        description: "read",
        inputSchema: { type: "object" },
      },
      {
        name: "edit_file",
        description: "edit",
        inputSchema: { type: "object" },
      },
    ],
    systemPrompt: "system policy",
    systemPromptBlocks: ["static policy", "stable context"],
    promptCacheKey: "cache-key",
    maxTokens: 128,
    toolChoice: "none",
    signal: new AbortController().signal,
    onRetry: () => {},
    onRateLimit: () => {},
  };
}

describe("provider request inspection", () => {
  it("exports only wire-visible request channels", () => {
    const wire = snapshotProviderRequestWire(providerCall());
    expect(wire.model).toBe("test-model");
    expect(wire.messages).toHaveLength(3);
    expect(wire.tools).toHaveLength(2);
    expect(wire.systemPromptBlocks).toEqual(["static policy", "stable context"]);
    expect(wire).not.toHaveProperty("signal");
    expect(wire).not.toHaveProperty("onRetry");
    expect(wire).not.toHaveProperty("onRateLimit");
  });

  it("reports request shape and matches the durable fingerprint for the same input", () => {
    const call = providerCall();
    const fingerprint = inspectProviderRequests([call])[0]!.fingerprint;
    const inspected = inspectProviderRequests([call], {
      originalFingerprints: [fingerprint],
    })[0]!;
    expect(inspected.fingerprintStatus).toBe("match");
    expect(inspected.shape).toMatchObject({
      model: "test-model",
      messageCount: 3,
      toolCount: 2,
      toolNames: ["read_file", "edit_file"],
      systemPromptChars: "system policy".length,
      systemPromptBlocks: 2,
      trailingUserMessageCount: 1,
      toolChoice: "none",
      hasPromptCacheKey: true,
    });
    expect(inspected.presentWireKeys).toContain("messages");
    expect(inspected.presentWireKeys).not.toContain("signal");
    expect(inspected.presentHostOnlyKeys).toEqual(expect.arrayContaining(["signal", "onRetry", "onRateLimit"]));
  });

  it("marks changed wire content as drift instead of a match", () => {
    const call = providerCall();
    const fingerprint = inspectProviderRequests([call])[0]!.fingerprint;
    const changed = { ...providerCall(), systemPrompt: "different policy" };
    const inspected = inspectProviderRequests([changed], {
      originalFingerprints: [fingerprint],
    })[0]!;
    expect(inspected.fingerprintStatus).toBe("drift");
    expect(inspected.originalFingerprint).toBe(fingerprint);
  });

  it("distinguishes unrecorded and missing original fingerprints", () => {
    const call = providerCall();
    expect(inspectProviderRequests([call], { originalFingerprints: [undefined] })[0]!.fingerprintStatus).toBe("unrecorded");
    expect(inspectProviderRequests([call], { originalFingerprints: [] })[0]!.fingerprintStatus).toBe("missing-original");
  });

  it("compares per-channel hashes from a durable input manifest", () => {
    const original = providerCall();
    const originalComponents = fingerprintProviderRequestComponents(original);
    const replayed = { ...providerCall(), systemPrompt: "different policy" };
    const inspected = inspectProviderRequests([replayed], {
      originalInputManifests: [
        {
          inputFingerprint: "original-full",
          wireMessagesHash: originalComponents.messages,
          ...(originalComponents.systemPrompt ? { systemPromptHash: originalComponents.systemPrompt } : {}),
          ...(originalComponents.tools ? { toolsHash: originalComponents.tools } : {}),
          controlsHash: originalComponents.controls,
        },
      ],
    })[0]!;
    expect(inspected.components).toEqual({
      messages: "match",
      systemPrompt: "drift",
      tools: "match",
      controls: "match",
      nativePrefix: "absent",
    });
  });

  it("builds a JSON export containing the reconstructed wire request", () => {
    const call = providerCall();
    const fingerprint = inspectProviderRequests([call])[0]!.fingerprint;
    const exported = buildProviderRequestExport([call], {
      originalFingerprints: [fingerprint],
    });
    expect(exported.version).toBe(1);
    expect(exported.requests).toHaveLength(1);
    expect(exported.requests[0]).toMatchObject({
      callIndex: 0,
      fingerprint,
      originalFingerprint: fingerprint,
      fingerprintStatus: "match",
    });
    expect(exported.requests[0]!.wire.messages).toHaveLength(3);
    expect(exported.requests[0]!.wire).not.toHaveProperty("signal");
    expect(() => JSON.stringify(exported)).not.toThrow();
  });
});

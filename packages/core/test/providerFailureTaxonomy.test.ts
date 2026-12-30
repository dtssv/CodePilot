import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { withProviderErrorTaxonomy } from "@codepilot/providers/errorTaxonomy.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, errorTurn, textTurn } from "./helpers/sessionTestkit.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

describe("provider failure taxonomy", () => {
  it("annotates provider error events without replacing explicit metadata", async () => {
    const implicit = new ScriptedChatProvider([errorTurn("OpenAI 413: request entity too large")]);
    const wrapped = withProviderErrorTaxonomy(implicit);
    expect(withProviderErrorTaxonomy(implicit)).toBe(wrapped);
    expect(withProviderErrorTaxonomy(wrapped)).toBe(wrapped);
    const events = [];
    for await (const event of wrapped.stream({
      model: "mock",
      messages: [],
      tools: [],
    }))
      events.push(event);
    expect(events[0]).toMatchObject({
      kind: "error",
      failureKind: "payload_too_large",
    });

    const explicit = new ScriptedChatProvider([[{ kind: "error", message: "gateway stopped", failureKind: "fatal" }]]);
    const explicitEvents = [];
    for await (const event of withProviderErrorTaxonomy(explicit).stream({
      model: "mock",
      messages: [],
      tools: [],
    }))
      explicitEvents.push(event);
    expect(explicitEvents[0]).toMatchObject({
      kind: "error",
      failureKind: "fatal",
    });
  });

  it("uses structured failure metadata before message classification for retry recovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-taxonomy-"));
    try {
      const provider = new ScriptedChatProvider([
        [
          {
            kind: "error",
            message: "prompt is too long",
            failureKind: "payload_too_large",
          },
        ],
        textTurn("recovered"),
      ]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools: new ToolRegistry(),
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 2,
        onEvent: (e) => void events.push(e),
      };

      const result = await runAgent({ history: [], userText: "run" }, deps);
      expect(result.error).toBeUndefined();
      expect(events.some((e) => e.type === "retry" && e.reason.includes("request too large") && !e.reason.includes("context overflow"))).toBe(true);
      expect(events.some((e) => e.type === "request" && e.failureKind === "payload_too_large")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries a media-count rejection with older media trimmed and learned caps applied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-media-recovery-"));
    try {
      const provider = new ScriptedChatProvider([
        errorTurn("400: too many images: at most 1 image per request"),
        textTurn("recovered"),
      ]);
      const events: Event[] = [];
      const mediaLimits = new (await import("@codepilot/agentloop/mediaLimit.js")).MediaLimitStore();
      const deps: AgentDeps = {
        provider,
        tools: new ToolRegistry(),
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 2,
        mediaLimits: {
          bounds: () => mediaLimits.bounds("s1", "route"),
          recordCountFailure: (message, sent) => mediaLimits.recordCountFailure("s1", "route", message, sent),
          recordPayloadFailure: (sentBytes) => mediaLimits.recordPayloadFailure("s1", "route", sentBytes),
        },
        onEvent: (e) => void events.push(e),
      };
      const history: Event[] = [
        {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "look at these" }],
          images: [
            { mediaType: "image/png", base64: "a".repeat(200) },
            { mediaType: "image/png", base64: "b".repeat(200) },
          ],
        } as Event,
      ];

      const result = await runAgent({ history, userText: "run" }, deps);
      expect(result.error).toBeUndefined();
      expect(provider.calls).toHaveLength(2);
      const firstImages = JSON.stringify(provider.calls[0]?.messages).match(/"type":"image"/g) ?? [];
      const secondImages = JSON.stringify(provider.calls[1]?.messages).match(/"type":"image"/g) ?? [];
      expect(firstImages).toHaveLength(2);
      expect(secondImages).toHaveLength(1);
      expect(events.some((e) => e.type === "retry" && e.reason.includes("trimming older media"))).toBe(true);
      expect(events.some((e) => e.type === "attempt" && e.shrinkStep === "media" && e.failureKind === "media_limit")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries an invalid reasoning-signature rejection once without replaying reasoning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-reasoning-recovery-"));
    try {
      const provider = new ScriptedChatProvider([errorTurn("400: Invalid signature in thinking block 2"), textTurn("recovered")]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools: new ToolRegistry(),
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 2,
        onEvent: (e) => void events.push(e),
      };
      const history: Event[] = [
        {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        },
        {
          type: "message",
          id: "a1",
          role: "assistant",
          content: [
            { type: "reasoning", text: "think", signature: "sig-abc" },
            { type: "text", text: "answer" },
          ],
        } as Event,
      ];

      await runAgent({ history, userText: "run" }, deps);

      expect(provider.calls).toHaveLength(2);
      expect(JSON.stringify(provider.calls[0]?.messages)).toContain("sig-abc");
      expect(JSON.stringify(provider.calls[1]?.messages)).not.toContain("sig-abc");
      expect(events.some((e) => e.type === "retry" && e.reason.includes("thinking-block signature rejected"))).toBe(true);
      expect(events.some((e) => e.type === "attempt" && e.failureKind === "invalid_reasoning" && e.outcome === "retry")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("terminates a content-filter finish without retrying and records the policy class", async () => {
    const dir = mkdtempSync(join(tmpdir(), "provider-content-policy-"));
    try {
      const provider = new ScriptedChatProvider([
        [
          { kind: "text_delta", messageId: "m_policy", text: "partial" },
          { kind: "done", finishReason: "content_filter" },
        ],
        textTurn("must not be requested"),
      ]);
      const events: Event[] = [];
      const deps: AgentDeps = {
        provider,
        tools: new ToolRegistry(),
        artifacts: new ArtifactStore(join(dir, "artifacts")),
        permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
        redactText: redactSecrets,
        config: { provider: "openai", model: "mock" },
        cwd: dir,
        maxTurns: 2,
        onEvent: (e) => void events.push(e),
      };

      await runAgent({ history: [], userText: "run" }, deps);

      expect(provider.calls).toHaveLength(1);
      expect(events.some((e) => e.type === "error" && e.message.includes("content policy"))).toBe(true);
      expect(events.some((e) => e.type === "attempt" && e.failureKind === "content_policy" && e.outcome === "error")).toBe(true);
      expect(events.some((e) => e.type === "retry")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

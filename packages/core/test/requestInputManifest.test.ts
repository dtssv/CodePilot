import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { fingerprintProviderRequestComponents } from "@codepilot/providers/requestInspection.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

type RequestInputEvent = Extract<Event, { type: "request_input" }>;

function baseDeps(dir: string, provider: ScriptedChatProvider, events: Event[]): AgentDeps {
  return {
    provider,
    tools: new ToolRegistry(),
    artifacts: new ArtifactStore(join(dir, "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "openai", model: "mock" },
    cwd: dir,
    maxTurns: 1,
    systemPrompt: {
      staticPrefix: "static instructions",
      stableContext: "<env>stable</env>",
      volatileSuffix: "now: 2026-01-01T00:00:00Z",
      dynamicSuffix: "",
      full: "",
    },
    onEvent: (e) => void events.push(e),
  };
}

async function runOne(deps: AgentDeps): Promise<void> {
  const result = await runAgent({ history: [], userText: "hello" }, deps);
  expect(result.finalText).toContain("ok");
}

describe("request input manifest", () => {
  it("persists component hashes and exact snapshots for generated request inputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-input-manifest-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      await runOne(deps);

      const manifest = events.find((e): e is RequestInputEvent => e.type === "request_input");
      const request = events.find((e) => e.type === "request") as Extract<Event, { type: "request" }> | undefined;
      expect(manifest).toBeDefined();
      expect(request?.inputFingerprint).toBe(manifest?.inputFingerprint);

      const call = provider.calls[0];
      const components = fingerprintProviderRequestComponents(call, dir);
      expect(manifest).toMatchObject({
        wireMessagesHash: components.messages,
        controlsHash: components.controls,
        systemPromptHash: components.systemPrompt,
        contextTransform: "absent",
        runtimeContext: "generated",
        trailingUser: "absent",
        nativePrefixState: "absent",
        providerOnlyTrailingCount: 0,
        messageCount: call.messages.length,
      });

      expect(manifest?.systemPromptArtifactRef).toMatch(/^art_/);
      expect(manifest?.controlsArtifactRef).toMatch(/^art_/);
      expect(manifest?.generatedSuffixArtifactRef).toMatch(/^art_/);
      expect(manifest?.messagesArtifactRef).toBeUndefined();

      const store = deps.artifacts;
      const systemPayload = JSON.parse(await store.read(manifest!.systemPromptArtifactRef!)) as {
        kind: string;
        systemPromptBlocks?: unknown[];
      };
      expect(systemPayload.kind).toBe("system-prompt");
      expect(systemPayload.systemPromptBlocks?.length).toBeGreaterThan(0);

      const suffixPayload = JSON.parse(await store.read(manifest!.generatedSuffixArtifactRef!)) as {
        kind: string;
        messages: ProviderMessage[];
      };
      expect(suffixPayload.kind).toBe("generated-suffixes");
      expect(suffixPayload.messages).toHaveLength(1);
      expect(suffixPayload.messages[0]).toMatchObject({ role: "system" });
      expect(suffixPayload.messages[0].content[0]).toMatchObject({
        type: "text",
      });
      const suffixText = suffixPayload.messages[0].content[0].type === "text" ? suffixPayload.messages[0].content[0].text : "";
      expect(suffixText).toContain("<runtime_context>");
      expect(suffixText).toContain("now: 2026-01-01T00:00:00Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists exact prompt composition attribution when available", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-input-prompt-composition-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      deps.systemPrompt = {
        staticPrefix: "STATIC\n",
        stableContext: "STABLE",
        volatileSuffix: "VOLATILE",
        dynamicSuffix: "STABLE",
        full: "STATIC\n\nSTABLE\n\nVOLATILE",
        composition: {
          static: [{ name: "policy", text: "STATIC", tokens: 1 }],
          stable: [{ name: "memory", text: "STABLE" }],
          volatile: [{ name: "runtime", text: "VOLATILE", reason: "clock changes" }],
        },
      };
      await runOne(deps);

      const manifest = events.find((e): e is RequestInputEvent => e.type === "request_input");
      expect(manifest?.promptCompositionArtifactRef).toMatch(/^art_/);
      const payload = JSON.parse(await deps.artifacts.read(manifest!.promptCompositionArtifactRef!)) as {
        kind: string;
        composition: { volatile: Array<{ name: string; reason?: string }> };
      };
      expect(payload.kind).toBe("prompt-composition");
      expect(payload.composition.volatile[0]).toMatchObject({
        name: "runtime",
        reason: "clock changes",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists secret-free provider construction and prepared-call configuration", async () => {
    class ConfigDescribingProvider extends ScriptedChatProvider {
      override describeConfiguration(): Record<string, unknown> {
        return {
          provider: "scripted-test",
          cache: { controlOnTools: false, ttl: "1h" },
          headerKeys: ["x-custom"],
        };
      }
    }
    const dir = mkdtempSync(join(tmpdir(), "request-input-provider-config-"));
    try {
      const provider = new ConfigDescribingProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      deps.providerCall = {
        purpose: "primary",
        adapter: provider,
        model: "logical",
        wireModel: "physical",
        contextWindow: 200_000,
        defaults: { maxOutputTokens: 32_000, reasoningEffort: "high" },
        headers: { "x-custom": "secret-value" },
      };
      await runOne(deps);

      const manifest = events.find((e): e is RequestInputEvent => e.type === "request_input");
      expect(manifest?.providerConfigArtifactRef).toMatch(/^art_/);
      const payload = JSON.parse(await deps.artifacts.read(manifest!.providerConfigArtifactRef!)) as {
        kind: string;
        adapterConfiguration?: Record<string, unknown>;
        preparedCall?: Record<string, unknown>;
      };
      expect(payload.kind).toBe("provider-config");
      expect(payload.adapterConfiguration).toMatchObject({
        provider: "scripted-test",
        cache: { controlOnTools: false, ttl: "1h" },
      });
      expect(payload.preparedCall).toMatchObject({
        purpose: "primary",
        model: "logical",
        wireModel: "physical",
        contextWindow: 200_000,
        defaults: { maxOutputTokens: 32_000, reasoningEffort: "high" },
        headerKeys: ["x-custom"],
      });
      expect(JSON.stringify(payload)).not.toContain("secret-value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("snapshots the base message view when a context transform rewrites it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-input-transform-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = {
        ...baseDeps(dir, provider, events),
        contextTransform: (view: ProviderMessage[]) =>
          view.map((message) => ({
            ...message,
            content: message.content.map((block) => (block.type === "text" ? { ...block, text: `${block.text}\nplugin-visible` } : block)),
          })),
      } satisfies AgentDeps;
      await runOne(deps);

      const manifest = events.find((e): e is RequestInputEvent => e.type === "request_input");
      expect(manifest?.contextTransform).toBe("rewritten");
      expect(manifest?.messagesArtifactRef).toMatch(/^art_/);
      const payload = JSON.parse(await deps.artifacts.read(manifest!.messagesArtifactRef!)) as {
        kind: string;
        messages: ProviderMessage[];
      };
      expect(payload.kind).toBe("provider-messages");
      expect(JSON.stringify(payload.messages)).toContain("plugin-visible");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("request input output-budget ledger", () => {
  it("records the exact Anthropic budget inputs, effective outputs, and clamp reasons", async () => {
    class AnthropicNamedScriptedProvider extends ScriptedChatProvider {
      readonly name = "anthropic";
    }
    const dir = mkdtempSync(join(tmpdir(), "request-input-budget-"));
    try {
      const provider = new AnthropicNamedScriptedProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      deps.config = {
        ...deps.config,
        maxTokens: 32_000,
        thinkingBudget: 32_000,
      };
      deps.providerCall = {
        purpose: "primary",
        adapter: provider,
        model: "claude-test",
        wireModel: "claude-test",
        defaults: {
          maxTokens: 32_000,
          maxOutputTokens: 32_000,
          thinkingBudget: 32_000,
        },
        headers: {},
      };
      await runOne(deps);

      const manifest = events.find((e): e is RequestInputEvent => e.type === "request_input");
      expect(manifest?.outputBudget).toEqual({
        provider: "anthropic",
        requestedMaxTokens: 32_000,
        hardMaxOutputTokens: 32_000,
        requestedThinkingBudget: 32_000,
        effectiveMaxTokens: 32_000,
        effectiveThinkingBudget: 27_904,
        thinkingEnabled: true,
        answerHeadroom: 4096,
        maxTokensClampedToHardCap: false,
        thinkingBudgetClamped: true,
        thinkingDisabledForAnswerRoom: false,
        reasons: ["thinking_budget_clamped_for_answer_room"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records Gemini hard-cap fitting without inventing an unbounded default", async () => {
    class GeminiNamedScriptedProvider extends ScriptedChatProvider {
      readonly name = "gemini";
    }
    const dir = mkdtempSync(join(tmpdir(), "request-input-gemini-budget-"));
    try {
      const provider = new GeminiNamedScriptedProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      deps.config = {
        ...deps.config,
        thinkingBudget: 32_000,
      };
      deps.providerCall = {
        purpose: "primary",
        adapter: provider,
        model: "gemini-test",
        wireModel: "gemini-test",
        defaults: {
          maxOutputTokens: 32_000,
          thinkingBudget: 32_000,
        },
        headers: {},
      };
      await runOne(deps);

      const manifest = events.find((e): e is RequestInputEvent => e.type === "request_input");
      expect(manifest?.outputBudget).toEqual({
        provider: "gemini",
        hardMaxOutputTokens: 32_000,
        requestedThinkingBudget: 32_000,
        effectiveMaxTokens: 32_000,
        effectiveThinkingBudget: 27_904,
        thinkingEnabled: true,
        answerHeadroom: 4096,
        maxTokensClampedToHardCap: true,
        thinkingBudgetClamped: true,
        thinkingDisabledForAnswerRoom: false,
        reasons: ["max_tokens_clamped_to_model_output_cap", "thinking_budget_clamped_for_answer_room"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

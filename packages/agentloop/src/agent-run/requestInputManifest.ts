// Durable provider-input manifests: persist component hashes plus compact
// artifact refs for the request channels that transcript events alone cannot
// reconstruct. The transcript remains authoritative for conversation content;
// artifacts store only generated or externally derived input layers.

import { createHash } from "node:crypto";
import type { ProviderMessage, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps } from "@codepilot/kernel/agentTypes.js";
import { fingerprintExactRequestValue, fingerprintRequestValue } from "@codepilot/providers/requestFingerprint.js";
import { fingerprintProviderRequestComponents, snapshotProviderRequestControls } from "@codepilot/providers/requestInspection.js";
import { resolveAnthropicOutputBudget } from "@codepilot/providers/anthropicBudget.js";
import { resolveGeminiOutputBudget } from "@codepilot/providers/geminiBudget.js";
import type { WireRequestProvenance } from "../streamOnce.js";

function artifactRefForJson(value: unknown): { ref: string; text: string } {
  const text = JSON.stringify(value, null, 2);
  const hash = createHash("sha256").update(text, "utf8").digest("hex");
  return { ref: `art_${hash}`, text };
}

async function writeJsonOnce(artifacts: AgentDeps["artifacts"], value: unknown, hint: string): Promise<string> {
  const { ref, text } = artifactRefForJson(value);
  const exists = artifacts.size ? (await artifacts.size(ref)) !== null : false;
  if (!exists) {
    await artifacts.write(text, hint);
  }
  return ref;
}

function systemPromptSnapshot(call: StreamChatOptions): unknown {
  return {
    version: 1,
    kind: "system-prompt",
    ...(call.systemPrompt !== undefined ? { systemPrompt: call.systemPrompt } : {}),
    ...(call.systemPromptBlocks !== undefined ? { systemPromptBlocks: call.systemPromptBlocks } : {}),
  };
}

function outputBudgetSnapshot(providerName: string, call: StreamChatOptions): Extract<Event, { type: "request_input" }>["outputBudget"] | undefined {
  if (providerName !== "anthropic" && providerName !== "gemini") return undefined;
  const resolved = providerName === "anthropic" ? resolveAnthropicOutputBudget(call) : resolveGeminiOutputBudget(call);
  return {
    provider: providerName,
    ...(call.inputFit?.requestedMaxTokens !== undefined
      ? { requestedMaxTokens: call.inputFit.requestedMaxTokens }
      : call.maxTokens !== undefined
        ? { requestedMaxTokens: call.maxTokens }
        : {}),
    ...(call.maxOutputTokens !== undefined ? { hardMaxOutputTokens: call.maxOutputTokens } : {}),
    requestedThinkingBudget: resolved.requestedThinkingBudget,
    ...(resolved.maxTokens !== undefined ? { effectiveMaxTokens: resolved.maxTokens } : {}),
    effectiveThinkingBudget: resolved.thinkingBudget,
    thinkingEnabled: resolved.thinkingEnabled,
    answerHeadroom: resolved.answerHeadroom,
    maxTokensClampedToHardCap: resolved.maxTokensClampedToHardCap,
    thinkingBudgetClamped: resolved.thinkingBudgetClamped,
    thinkingDisabledForAnswerRoom: resolved.thinkingDisabledForAnswerRoom,
    reasons: resolved.reasons,
  };
}

function providerConfigSnapshot(deps: AgentDeps): Record<string, unknown> | undefined {
  const adapterConfiguration = deps.provider.describeConfiguration?.();
  const prepared = deps.providerCall
    ? {
        purpose: deps.providerCall.purpose,
        model: deps.providerCall.model,
        wireModel: deps.providerCall.wireModel,
        ...(deps.providerCall.contextWindow !== undefined ? { contextWindow: deps.providerCall.contextWindow } : {}),
        defaults: deps.providerCall.defaults,
        headerKeys: Object.keys(deps.providerCall.headers).sort(),
      }
    : undefined;
  if (!adapterConfiguration && !prepared) return undefined;
  return {
    version: 1,
    kind: "provider-config",
    provider: deps.provider.name,
    ...(adapterConfiguration ? { adapterConfiguration } : {}),
    ...(prepared ? { preparedCall: prepared } : {}),
  };
}

/** Persist one request-input manifest immediately before its timing row. */
export async function persistRequestInputManifest(args: {
  deps: AgentDeps;
  emit: (e: Event) => Promise<void>;
  wireRequest: StreamChatOptions;
  provenance: WireRequestProvenance;
  preTransformMessages: readonly ProviderMessage[];
  providerOnlyTrailingCount: number;
  inputFingerprint: string;
}): Promise<void> {
  const { deps, wireRequest, provenance } = args;
  const components = fingerprintProviderRequestComponents(wireRequest, deps.cwd);
  const baseMessages = wireRequest.messages.slice(0, provenance.baseMessageCount);
  const baseMessagesHash =
    provenance.baseMessageCount === wireRequest.messages.length ? components.messages : fingerprintRequestValue(baseMessages, deps.cwd);
  const contextTransform = deps.contextTransform
    ? fingerprintExactRequestValue(args.preTransformMessages) === fingerprintExactRequestValue(baseMessages)
      ? "unchanged"
      : "rewritten"
    : "absent";

  const systemPromptArtifactRef = components.systemPrompt
    ? await writeJsonOnce(deps.artifacts, systemPromptSnapshot(wireRequest), "provider request system prompt")
    : undefined;
  const toolsArtifactRef =
    components.tools && wireRequest.tools
      ? await writeJsonOnce(deps.artifacts, { version: 1, kind: "tool-schemas", tools: wireRequest.tools }, "provider request tool schemas")
      : undefined;
  const controlsArtifactRef = await writeJsonOnce(
    deps.artifacts,
    {
      version: 1,
      kind: "request-controls",
      controls: snapshotProviderRequestControls(wireRequest),
    },
    "provider request controls",
  );
  const transcriptProjection = deps.transcriptProjection ?? "live";
  const messagesArtifactRef =
    contextTransform === "rewritten" || args.providerOnlyTrailingCount > 0 || transcriptProjection !== "live"
      ? await writeJsonOnce(deps.artifacts, { version: 1, kind: "provider-messages", messages: baseMessages }, "provider request base messages")
      : undefined;
  const generatedSuffixArtifactRef =
    provenance.suffixMessages.length > 0
      ? await writeJsonOnce(
          deps.artifacts,
          {
            version: 1,
            kind: "generated-suffixes",
            messages: provenance.suffixMessages,
          },
          "provider request generated suffixes",
        )
      : undefined;
  const nativePrefixArtifactRef = wireRequest.nativePrefix
    ? await writeJsonOnce(
        deps.artifacts,
        {
          version: 1,
          kind: "native-prefix",
          nativePrefix: wireRequest.nativePrefix,
        },
        "provider native compaction prefix",
      )
    : undefined;
  const providerConfig = providerConfigSnapshot(deps);
  const providerConfigArtifactRef = providerConfig ? await writeJsonOnce(deps.artifacts, providerConfig, "provider adapter construction config") : undefined;
  const promptComposition = deps.systemPrompt?.composition
    ? {
        version: 1,
        kind: "prompt-composition",
        composition: deps.systemPrompt.composition,
      }
    : undefined;
  const promptCompositionArtifactRef = promptComposition
    ? await writeJsonOnce(deps.artifacts, promptComposition, "provider request prompt composition")
    : undefined;
  const outputBudget = outputBudgetSnapshot(deps.provider.name, wireRequest);

  await args.emit({
    type: "request_input",
    inputFingerprint: args.inputFingerprint,
    wireMessagesHash: components.messages,
    baseMessagesHash,
    ...(components.systemPrompt ? { systemPromptHash: components.systemPrompt } : {}),
    ...(components.tools ? { toolsHash: components.tools } : {}),
    controlsHash: components.controls,
    ...(components.nativePrefix ? { nativePrefixHash: components.nativePrefix } : {}),
    ...(systemPromptArtifactRef ? { systemPromptArtifactRef } : {}),
    ...(toolsArtifactRef ? { toolsArtifactRef } : {}),
    controlsArtifactRef,
    ...(messagesArtifactRef ? { messagesArtifactRef } : {}),
    ...(generatedSuffixArtifactRef ? { generatedSuffixArtifactRef } : {}),
    ...(nativePrefixArtifactRef ? { nativePrefixArtifactRef } : {}),
    ...(providerConfigArtifactRef ? { providerConfigArtifactRef } : {}),
    ...(promptCompositionArtifactRef ? { promptCompositionArtifactRef } : {}),
    contextTransform,
    transcriptProjection,
    runtimeContext: provenance.hasRuntimeContext ? "generated" : "absent",
    trailingUser: provenance.hasTrailingUser ? "generated" : "absent",
    nativePrefixState: wireRequest.nativePrefix ? "adopted-opaque" : "absent",
    providerOnlyTrailingCount: args.providerOnlyTrailingCount,
    messageCount: wireRequest.messages.length,
    toolCount: wireRequest.tools?.length ?? 0,
    systemPromptBlockCount: wireRequest.systemPromptBlocks?.length ?? 0,
    ...(wireRequest.inputFit ? { inputFit: wireRequest.inputFit } : {}),
    ...(outputBudget ? { outputBudget } : {}),
  });
}

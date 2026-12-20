// Provider-request inspection for replay diagnostics. The key inventory is
// exhaustive by construction: adding a StreamChatOptions field without
// classifying it as wire-visible or host-only fails typechecking here.

import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { fingerprintProviderCalls, fingerprintRequestValue } from "./requestFingerprint.js";
import {
  reconstructAnthropicCacheBreakpoints,
  type AnthropicCacheBreakpointReconstruction,
  type AnthropicCachePlacementConfig,
} from "./anthropicCache.js";

export const WIRE_VISIBLE_STREAM_OPTION_KEYS = [
  "model",
  "messages",
  "tools",
  "systemPrompt",
  "systemPromptBlocks",
  "promptCacheKey",
  "maxTokens",
  "maxOutputTokens",
  "reasoningEffort",
  "thinkingBudget",
  "reasoningWire",
  "responseFormat",
  "toolChoice",
  "contextManagement",
  "nativePrefix",
] as const;

export const HOST_ONLY_STREAM_OPTION_KEYS = [
  "signal",
  "auxiliary",
  "onRetry",
  "onRateLimit",
  "inputFit",
  "retryBudget",
] as const;

export const WIRE_CONTENT_STREAM_OPTION_KEYS = [
  "messages",
  "tools",
  "systemPrompt",
  "systemPromptBlocks",
  "nativePrefix",
] as const;

export const WIRE_CONTROL_STREAM_OPTION_KEYS = [
  "model",
  "promptCacheKey",
  "maxTokens",
  "maxOutputTokens",
  "reasoningEffort",
  "thinkingBudget",
  "reasoningWire",
  "responseFormat",
  "toolChoice",
  "contextManagement",
] as const;

export type WireVisibleStreamOptionKey = (typeof WIRE_VISIBLE_STREAM_OPTION_KEYS)[number];
export type HostOnlyStreamOptionKey = (typeof HOST_ONLY_STREAM_OPTION_KEYS)[number];
export type WireContentStreamOptionKey = (typeof WIRE_CONTENT_STREAM_OPTION_KEYS)[number];
export type WireControlStreamOptionKey = (typeof WIRE_CONTROL_STREAM_OPTION_KEYS)[number];

function assertNever<T extends never>(): void {}
assertNever<Exclude<keyof StreamChatOptions, WireVisibleStreamOptionKey | HostOnlyStreamOptionKey>>();
assertNever<WireVisibleStreamOptionKey & HostOnlyStreamOptionKey>();
assertNever<Exclude<WireVisibleStreamOptionKey, WireContentStreamOptionKey | WireControlStreamOptionKey>>();
assertNever<WireContentStreamOptionKey & WireControlStreamOptionKey>();

/** JSON-serializable provider request fields that can influence the wire call. */
export type ProviderRequestWireSnapshot = Partial<Pick<StreamChatOptions, WireVisibleStreamOptionKey>>;

export interface ProviderRequestComponentFingerprints {
  systemPrompt?: string;
  messages: string;
  tools?: string;
  controls: string;
  nativePrefix?: string;
}

export function snapshotProviderRequestControls(call: StreamChatOptions): Partial<Pick<StreamChatOptions, WireControlStreamOptionKey>> {
  const out: Record<string, unknown> = {};
  for (const key of WIRE_CONTROL_STREAM_OPTION_KEYS) {
    const value = call[key];
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<Pick<StreamChatOptions, WireControlStreamOptionKey>>;
}

/** Fingerprint the semantic request channels independently so a durable
 * manifest can say WHICH part drifted, not only THAT the full input drifted. */
export function fingerprintProviderRequestComponents(
  call: StreamChatOptions,
  cwd = "",
): ProviderRequestComponentFingerprints {
  const systemValue = {
    ...(call.systemPrompt !== undefined ? { systemPrompt: call.systemPrompt } : {}),
    ...(call.systemPromptBlocks !== undefined ? { systemPromptBlocks: call.systemPromptBlocks } : {}),
  };
  return {
    ...(call.systemPrompt !== undefined || call.systemPromptBlocks !== undefined
      ? { systemPrompt: fingerprintRequestValue(systemValue, cwd) }
      : {}),
    messages: fingerprintRequestValue(call.messages, cwd),
    ...(call.tools !== undefined ? { tools: fingerprintRequestValue(call.tools, cwd) } : {}),
    controls: fingerprintRequestValue(snapshotProviderRequestControls(call), cwd),
    ...(call.nativePrefix !== undefined ? { nativePrefix: fingerprintRequestValue(call.nativePrefix, cwd) } : {}),
  };
}

/** Copy the wire-visible portion of a provider call, dropping callbacks and abort state. */
export function snapshotProviderRequestWire(call: StreamChatOptions): ProviderRequestWireSnapshot {
  const out: Record<string, unknown> = {};
  for (const key of WIRE_VISIBLE_STREAM_OPTION_KEYS) {
    const value = call[key];
    if (value !== undefined) out[key] = value;
  }
  // The tuple iteration is heterogeneous; the keys above are the exact keys of
  // the snapshot type, which TypeScript cannot verify through a dynamic index.
  return out as ProviderRequestWireSnapshot;
}

export type ReplayRequestFingerprintStatus = "match" | "drift" | "unrecorded" | "missing-original";
export type ComponentFingerprintStatus = "match" | "drift" | "absent" | "missing" | "unexpected";

/** Narrow structural view of the durable request_input event consumed by the
 * inspector. Keeping it local avoids coupling replay inspection to session-store IO. */
export interface ProviderRequestInputManifestLike {
  inputFingerprint: string;
  wireMessagesHash: string;
  baseMessagesHash?: string;
  systemPromptHash?: string;
  toolsHash?: string;
  controlsHash: string;
  nativePrefixHash?: string;
  systemPromptArtifactRef?: string;
  toolsArtifactRef?: string;
  controlsArtifactRef?: string;
  messagesArtifactRef?: string;
  generatedSuffixArtifactRef?: string;
  nativePrefixArtifactRef?: string;
  providerConfigArtifactRef?: string;
  promptCompositionArtifactRef?: string;
  contextTransform?: "absent" | "unchanged" | "rewritten";
  transcriptProjection?: "live" | "full-history-fork-raw";
  runtimeContext?: "absent" | "generated";
  trailingUser?: "absent" | "generated";
  nativePrefixState?: "absent" | "adopted-opaque";
  providerOnlyTrailingCount?: number;
  outputBudget?: {
    provider: string;
    requestedMaxTokens?: number;
    hardMaxOutputTokens?: number;
    requestedThinkingBudget: number;
    effectiveMaxTokens?: number;
    effectiveThinkingBudget: number;
    thinkingEnabled: boolean;
    answerHeadroom: number;
    maxTokensClampedToHardCap: boolean;
    thinkingBudgetClamped: boolean;
    thinkingDisabledForAnswerRoom: boolean;
    reasons: string[];
  };
}

function componentStatus(actual: string | undefined, expected: string | undefined): ComponentFingerprintStatus {
  if (expected === undefined) return actual === undefined ? "absent" : "unexpected";
  if (actual === undefined) return "missing";
  return actual === expected ? "match" : "drift";
}

export interface ProviderRequestComponentComparison {
  messages: ComponentFingerprintStatus;
  systemPrompt: ComponentFingerprintStatus;
  tools: ComponentFingerprintStatus;
  controls: ComponentFingerprintStatus;
  nativePrefix: ComponentFingerprintStatus;
}

export interface ProviderRequestInspection {
  callIndex: number;
  fingerprint: string;
  originalFingerprint?: string;
  fingerprintStatus: ReplayRequestFingerprintStatus;
  components?: ProviderRequestComponentComparison;
  originalInputManifest?: ProviderRequestInputManifestLike;
  anthropicCacheBreakpoints?: AnthropicCacheBreakpointReconstruction;
  shape: {
    model: string;
    messageCount: number;
    toolCount: number;
    toolNames: string[];
    systemPromptChars: number;
    systemPromptBlocks: number;
    trailingUserMessageCount: number;
    toolChoice: "auto" | "none";
    usesNativePrefix: boolean;
    usesServerContextManagement: boolean;
    hasPromptCacheKey: boolean;
  };
  presentWireKeys: WireVisibleStreamOptionKey[];
  presentHostOnlyKeys: HostOnlyStreamOptionKey[];
}

export interface ProviderRequestExportEntry {
  callIndex: number;
  fingerprint: string;
  originalFingerprint?: string;
  fingerprintStatus: ReplayRequestFingerprintStatus;
  components?: ProviderRequestComponentComparison;
  originalInputManifest?: ProviderRequestInputManifestLike;
  anthropicCacheBreakpoints?: AnthropicCacheBreakpointReconstruction;
  wire: ProviderRequestWireSnapshot;
}

export interface ProviderRequestExport {
  version: 1;
  requests: ProviderRequestExportEntry[];
}

function fingerprintStatus(actual: string, original: string | undefined, hasOriginalRow: boolean): ReplayRequestFingerprintStatus {
  if (!hasOriginalRow) return "missing-original";
  if (original === undefined) return "unrecorded";
  return original === actual ? "match" : "drift";
}

function trailingUserMessageCount(messages: readonly { role: string }[]): number {
  let count = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role !== "user") break;
    count++;
  }
  return count;
}

/** Inspect replay-captured calls and correlate them by order with durable request rows. */
export function inspectProviderRequests(
  calls: readonly StreamChatOptions[],
  args: {
    cwd?: string;
    originalFingerprints?: readonly (string | undefined)[];
    originalInputManifests?: readonly ProviderRequestInputManifestLike[];
    anthropicCache?: AnthropicCachePlacementConfig;
  } = {},
): ProviderRequestInspection[] {
  return calls.map((call, callIndex) => {
    const cwd = args.cwd ?? "";
    const fingerprint = fingerprintProviderCalls([call], cwd)[0]!;
    const originalFingerprint = args.originalFingerprints?.[callIndex];
    const hasOriginalRow = args.originalFingerprints !== undefined && callIndex < args.originalFingerprints.length;
    const manifest = args.originalInputManifests?.[callIndex];
    const actualComponents = fingerprintProviderRequestComponents(call, cwd);
    const components = manifest
      ? {
          messages: componentStatus(actualComponents.messages, manifest.wireMessagesHash),
          systemPrompt: componentStatus(actualComponents.systemPrompt, manifest.systemPromptHash),
          tools: componentStatus(actualComponents.tools, manifest.toolsHash),
          controls: componentStatus(actualComponents.controls, manifest.controlsHash),
          nativePrefix: componentStatus(actualComponents.nativePrefix, manifest.nativePrefixHash),
        }
      : undefined;
    const anthropicCacheBreakpoints = args.anthropicCache
      ? reconstructAnthropicCacheBreakpoints(call, args.anthropicCache)
      : undefined;
    return {
      callIndex,
      fingerprint,
      ...(originalFingerprint !== undefined ? { originalFingerprint } : {}),
      fingerprintStatus: fingerprintStatus(fingerprint, originalFingerprint, hasOriginalRow),
      ...(components ? { components } : {}),
      ...(manifest ? { originalInputManifest: manifest } : {}),
      ...(anthropicCacheBreakpoints ? { anthropicCacheBreakpoints } : {}),
      shape: {
        model: call.model,
        messageCount: call.messages.length,
        toolCount: call.tools?.length ?? 0,
        toolNames: (call.tools ?? []).map((tool) => tool.name),
        systemPromptChars: call.systemPrompt?.length ?? 0,
        systemPromptBlocks: call.systemPromptBlocks?.length ?? 0,
        trailingUserMessageCount: trailingUserMessageCount(call.messages),
        toolChoice: call.toolChoice ?? "auto",
        usesNativePrefix: call.nativePrefix !== undefined,
        usesServerContextManagement: call.contextManagement !== undefined,
        hasPromptCacheKey: call.promptCacheKey !== undefined,
      },
      presentWireKeys: WIRE_VISIBLE_STREAM_OPTION_KEYS.filter((key) => call[key] !== undefined),
      presentHostOnlyKeys: HOST_ONLY_STREAM_OPTION_KEYS.filter((key) => call[key] !== undefined),
    };
  });
}

/** Build a complete JSON export of replay-captured wire-visible provider requests. */
export function buildProviderRequestExport(
  calls: readonly StreamChatOptions[],
  args: {
    cwd?: string;
    originalFingerprints?: readonly (string | undefined)[];
    originalInputManifests?: readonly ProviderRequestInputManifestLike[];
    anthropicCache?: AnthropicCachePlacementConfig;
  } = {},
): ProviderRequestExport {
  const inspections = inspectProviderRequests(calls, args);
  return {
    version: 1,
    requests: calls.map((call, callIndex) => {
      const inspection = inspections[callIndex]!;
      return {
        callIndex,
        fingerprint: inspection.fingerprint,
        ...(inspection.originalFingerprint !== undefined ? { originalFingerprint: inspection.originalFingerprint } : {}),
        fingerprintStatus: inspection.fingerprintStatus,
        ...(inspection.components ? { components: inspection.components } : {}),
        ...(inspection.originalInputManifest ? { originalInputManifest: inspection.originalInputManifest } : {}),
        ...(inspection.anthropicCacheBreakpoints ? { anthropicCacheBreakpoints: inspection.anthropicCacheBreakpoints } : {}),
        wire: snapshotProviderRequestWire(call),
      };
    }),
  };
}

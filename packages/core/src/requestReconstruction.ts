// Offline provider-request reconstruction from durable session JSONL plus
// content-addressed request-input artifacts. This module does not run a
// replay: each `request_input` row is correlated with the transcript prefix at
// its own event index, exact artifact channels are read back, and the one
// transcript-derived channel (ordinary messages) is verified against the
// durable component hashes before the reconstruction is called exact.

import type { ProviderMessage, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import { compactTranscriptToProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { liveTranscript } from "@codepilot/context/compaction.js";
import {
  fingerprintProviderRequestComponents,
  snapshotProviderRequestWire,
  type ProviderRequestInputManifestLike,
} from "@codepilot/providers/requestInspection.js";
import { fingerprintProviderCalls, fingerprintRequestValue } from "@codepilot/providers/requestFingerprint.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";

type RequestInputEvent = Extract<Event, { type: "request_input" }>;

export type RequestChannel = "messages" | "systemPrompt" | "tools" | "controls" | "generatedSuffixes" | "nativePrefix";

export type RequestChannelReconstructionStatus =
  | "exact-artifact"
  | "transcript-derived-match"
  | "transcript-derived-drift"
  | "not-present"
  | "missing-artifact"
  | "invalid-artifact"
  | "unavailable";

export interface RequestChannelDiagnostic {
  status: RequestChannelReconstructionStatus;
  artifactRef?: string;
  detail?: string;
}

export interface OfflineRequestReconstruction {
  /** Provider-call ordinal among durable request_input rows. */
  callIndex: number;
  /** Index of the request_input event in the source event array. */
  eventIndex: number;
  inputFingerprint: string;
  reconstructedFingerprint?: string;
  fingerprintStatus: "match" | "drift" | "unavailable";
  status: "exact" | "partial" | "unreconstructable";
  channels: Record<RequestChannel, RequestChannelDiagnostic>;
  /** Best-effort reconstructed call. Present whenever the required control
   * and message channels could be assembled, even if a later hash check shows
   * that transcript-only message derivation was insufficient. */
  call?: StreamChatOptions;
  /** Parsed provider-config artifact when present/readable. */
  providerConfig?: unknown;
}

export interface OfflineRequestReconstructionResult {
  version: 1;
  artifactStoreDir?: string;
  requests: OfflineRequestReconstruction[];
}

interface ArtifactReadOk {
  ok: true;
  value: unknown;
}

interface ArtifactReadErr {
  ok: false;
  status: "missing-artifact" | "invalid-artifact";
  detail: string;
}

function artifactFailure(err: unknown): ArtifactReadErr {
  const message = err instanceof Error ? err.message : String(err);
  return {
    ok: false,
    status: message.includes("artifact unavailable") ? "missing-artifact" : "invalid-artifact",
    detail: message,
  };
}

async function readArtifact(store: ArtifactStore, ref: string | undefined): Promise<ArtifactReadOk | ArtifactReadErr | undefined> {
  if (!ref) return undefined;
  try {
    return { ok: true, value: await store.readJson(ref) };
  } catch (err) {
    return artifactFailure(err);
  }
}

function objectField(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

function messagesFromArtifact(value: unknown): ProviderMessage[] | undefined {
  const messages = objectField(value, "messages");
  return Array.isArray(messages) ? (messages as ProviderMessage[]) : undefined;
}

function inferCwd(events: readonly Event[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const cwd = events[i]?.cwd;
    if (typeof cwd === "string" && cwd.length > 0) return cwd;
  }
  return undefined;
}

function diagnostic(status: RequestChannelReconstructionStatus, artifactRef?: string, detail?: string): RequestChannelDiagnostic {
  return {
    status,
    ...(artifactRef ? { artifactRef } : {}),
    ...(detail ? { detail } : {}),
  };
}

function missingArtifactDiagnostic(ref: string, read: ArtifactReadErr): RequestChannelDiagnostic {
  return diagnostic(read.status, ref, read.detail);
}

function channelEntries(): Record<RequestChannel, RequestChannelDiagnostic> {
  return {
    messages: diagnostic("unavailable"),
    systemPrompt: diagnostic("not-present"),
    tools: diagnostic("not-present"),
    controls: diagnostic("unavailable"),
    generatedSuffixes: diagnostic("not-present"),
    nativePrefix: diagnostic("not-present"),
  };
}

type ArtifactReadFn = (ref: string | undefined) => ArtifactReadOk | ArtifactReadErr | undefined;

interface RequestChannelArtifacts {
  controls: Partial<StreamChatOptions> | undefined;
  systemPrompt: string | undefined;
  systemPromptBlocks: string[] | undefined;
  tools: StreamChatOptions["tools"] | undefined;
  providerConfig: unknown;
  generated: ProviderMessage[];
  nativePrefix: StreamChatOptions["nativePrefix"] | undefined;
  baseMessages: ProviderMessage[] | undefined;
}

function readRequestChannelArtifacts(input: {
  manifest: RequestInputEvent;
  store: ArtifactStore | undefined;
  channels: Record<RequestChannel, RequestChannelDiagnostic>;
  readFor: ArtifactReadFn;
  events: readonly Event[];
  eventIndex: number;
  sourceCwd: string | undefined;
}): RequestChannelArtifacts {
  const { manifest, store, channels, readFor, events, eventIndex, sourceCwd } = input;
  // Controls are the root of the reconstruction: they carry model and all
  // wire-control knobs, but intentionally not the content channels.
  let controls: Partial<StreamChatOptions> | undefined;
  if (!manifest.controlsArtifactRef) {
    channels.controls = diagnostic("unavailable");
  } else if (!store) {
    channels.controls = diagnostic("unavailable", manifest.controlsArtifactRef, "no artifact store available");
  } else {
    const read = readFor(manifest.controlsArtifactRef);
    const payload = read?.ok ? objectField(read.value, "controls") : undefined;
    if (read?.ok && payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
      controls = payload as Partial<StreamChatOptions>;
      channels.controls = diagnostic("exact-artifact", manifest.controlsArtifactRef);
    } else if (read && !read.ok) {
      channels.controls = missingArtifactDiagnostic(manifest.controlsArtifactRef, read);
    } else {
      channels.controls = diagnostic("invalid-artifact", manifest.controlsArtifactRef, "request-controls artifact lacks a controls object");
    }
  }

  let systemPrompt: string | undefined;
  let systemPromptBlocks: string[] | undefined;
  if (manifest.systemPromptArtifactRef) {
    const read = readFor(manifest.systemPromptArtifactRef);
    if (!store) {
      channels.systemPrompt = diagnostic("unavailable", manifest.systemPromptArtifactRef, "no artifact store available");
    } else if (read?.ok) {
      const sp = objectField(read.value, "systemPrompt");
      const blocks = objectField(read.value, "systemPromptBlocks");
      systemPrompt = typeof sp === "string" ? sp : undefined;
      systemPromptBlocks = Array.isArray(blocks) ? blocks.filter((b): b is string => typeof b === "string") : undefined;
      channels.systemPrompt = diagnostic("exact-artifact", manifest.systemPromptArtifactRef);
    } else if (read && !read.ok) {
      channels.systemPrompt = missingArtifactDiagnostic(manifest.systemPromptArtifactRef, read);
    } else {
      channels.systemPrompt = diagnostic("invalid-artifact", manifest.systemPromptArtifactRef, "unreadable system-prompt artifact");
    }
  }

  let tools: StreamChatOptions["tools"] | undefined;
  if (manifest.toolsArtifactRef) {
    const read = readFor(manifest.toolsArtifactRef);
    const value = read?.ok ? objectField(read.value, "tools") : undefined;
    if (!store) {
      channels.tools = diagnostic("unavailable", manifest.toolsArtifactRef, "no artifact store available");
    } else if (read?.ok && Array.isArray(value)) {
      tools = value as NonNullable<StreamChatOptions["tools"]>;
      channels.tools = diagnostic("exact-artifact", manifest.toolsArtifactRef);
    } else if (read && !read.ok) {
      channels.tools = missingArtifactDiagnostic(manifest.toolsArtifactRef, read);
    } else {
      channels.tools = diagnostic("invalid-artifact", manifest.toolsArtifactRef, "tool-schemas artifact lacks a tools array");
    }
  }

  let providerConfig: unknown;
  if (manifest.providerConfigArtifactRef) {
    const read = readFor(manifest.providerConfigArtifactRef);
    if (read?.ok) providerConfig = read.value;
  }

  let generated: ProviderMessage[] = [];
  if (manifest.generatedSuffixArtifactRef) {
    const read = readFor(manifest.generatedSuffixArtifactRef);
    if (!store) {
      channels.generatedSuffixes = diagnostic("unavailable", manifest.generatedSuffixArtifactRef, "no artifact store available");
    } else if (read?.ok && messagesFromArtifact(read.value)) {
      generated = messagesFromArtifact(read.value)!;
      channels.generatedSuffixes = diagnostic("exact-artifact", manifest.generatedSuffixArtifactRef);
    } else if (read && !read.ok) {
      channels.generatedSuffixes = missingArtifactDiagnostic(manifest.generatedSuffixArtifactRef, read);
    } else {
      channels.generatedSuffixes = diagnostic("invalid-artifact", manifest.generatedSuffixArtifactRef, "generated-suffixes artifact lacks a messages array");
    }
  }

  let nativePrefix: StreamChatOptions["nativePrefix"] | undefined;
  if (manifest.nativePrefixArtifactRef) {
    const read = readFor(manifest.nativePrefixArtifactRef);
    const value = read?.ok ? objectField(read.value, "nativePrefix") : undefined;
    if (!store) {
      channels.nativePrefix = diagnostic("unavailable", manifest.nativePrefixArtifactRef, "no artifact store available");
    } else if (read?.ok && value !== null && typeof value === "object" && !Array.isArray(value)) {
      nativePrefix = value as NonNullable<StreamChatOptions["nativePrefix"]>;
      channels.nativePrefix = diagnostic("exact-artifact", manifest.nativePrefixArtifactRef);
    } else if (read && !read.ok) {
      channels.nativePrefix = missingArtifactDiagnostic(manifest.nativePrefixArtifactRef, read);
    } else {
      channels.nativePrefix = diagnostic("invalid-artifact", manifest.nativePrefixArtifactRef, "native-prefix artifact lacks a nativePrefix object");
    }
  }

  // Ordinary messages are transcript-derived by design. The exact base view
  // is artifact-backed only when a plugin transform or provider-only nudge
  // made it diverge from the durable transcript. In the common case we
  // rebuild the same provider shape and then prove sufficiency with hashes.
  let baseMessages: ProviderMessage[] | undefined;
  if (manifest.messagesArtifactRef) {
    const read = readFor(manifest.messagesArtifactRef);
    const value = read?.ok ? messagesFromArtifact(read.value) : undefined;
    if (!store) {
      channels.messages = diagnostic("unavailable", manifest.messagesArtifactRef, "no artifact store available");
    } else if (read?.ok && value) {
      baseMessages = value;
      channels.messages = diagnostic("exact-artifact", manifest.messagesArtifactRef);
    } else if (read && !read.ok) {
      channels.messages = missingArtifactDiagnostic(manifest.messagesArtifactRef, read);
    } else {
      channels.messages = diagnostic("invalid-artifact", manifest.messagesArtifactRef, "provider-messages artifact lacks a messages array");
    }
  } else if ((manifest.transcriptProjection ?? "live") !== "live") {
    channels.messages = diagnostic(
      "unavailable",
      undefined,
      `transcript projection ${manifest.transcriptProjection} requires an exact provider-messages artifact`,
    );
  } else {
    // Session execution does not send the raw append-only prefix directly:
    // summary compaction, rewind hiding, and durable micro-fold overlays are
    // projected first (`host.events = liveTranscript(...)`). Reconstruction
    // must apply the same projection before transcript→provider mapping, or
    // a compacted session would falsely appear to resend dropped history.
    baseMessages = compactTranscriptToProviderMessages(liveTranscript(events.slice(0, eventIndex)), "");
    const baseHash = fingerprintRequestValue(baseMessages, sourceCwd ?? "");
    channels.messages = diagnostic(
      manifest.baseMessagesHash === undefined || baseHash === manifest.baseMessagesHash ? "transcript-derived-match" : "transcript-derived-drift",
      undefined,
      manifest.baseMessagesHash === undefined || baseHash === manifest.baseMessagesHash
        ? undefined
        : "transcript derivation does not match the durable baseMessagesHash; compaction/fold/trim reconstruction inputs are not fully recorded",
    );
  }

  return {
    controls,
    systemPrompt,
    systemPromptBlocks,
    tools,
    providerConfig,
    generated,
    nativePrefix,
    baseMessages,
  };
}

function assembleReconstructedCall(input: {
  manifest: RequestInputEvent;
  artifacts: RequestChannelArtifacts;
  channels: Record<RequestChannel, RequestChannelDiagnostic>;
  sourceCwd: string | undefined;
}): {
  call: StreamChatOptions | undefined;
  reconstructedFingerprint: string | undefined;
  fingerprintStatus: OfflineRequestReconstruction["fingerprintStatus"];
} {
  const { manifest, artifacts, channels, sourceCwd } = input;
  const { controls, systemPrompt, systemPromptBlocks, tools, generated, nativePrefix, baseMessages } = artifacts;
  const canAssemble =
    controls !== undefined &&
    baseMessages !== undefined &&
    channels.generatedSuffixes.status !== "missing-artifact" &&
    channels.generatedSuffixes.status !== "invalid-artifact" &&
    channels.generatedSuffixes.status !== "unavailable";
  let call: StreamChatOptions | undefined;
  let reconstructedFingerprint: string | undefined;
  let fingerprintStatus: OfflineRequestReconstruction["fingerprintStatus"] = "unavailable";
  if (canAssemble && controls && baseMessages) {
    const messages = [...baseMessages, ...generated];
    call = {
      model: controls.model ?? "unknown",
      ...controls,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(systemPromptBlocks !== undefined ? { systemPromptBlocks } : {}),
      ...(nativePrefix !== undefined ? { nativePrefix } : {}),
    } as StreamChatOptions;
    reconstructedFingerprint = fingerprintProviderCalls([call], sourceCwd ?? "")[0];
    fingerprintStatus = reconstructedFingerprint === manifest.inputFingerprint ? "match" : "drift";

    // Verify content channels independently as well. The full fingerprint
    // can normalize volatile runtime text away; these hashes are the same
    // component hashes the manifest writer used.
    const components = fingerprintProviderRequestComponents(call, sourceCwd ?? "");
    if (channels.messages.status === "exact-artifact" && manifest.baseMessagesHash) {
      const exactBaseHash = fingerprintRequestValue(baseMessages, sourceCwd ?? "");
      if (exactBaseHash !== manifest.baseMessagesHash) {
        channels.messages = diagnostic("invalid-artifact", manifest.messagesArtifactRef, "provider-messages artifact hash does not match baseMessagesHash");
      }
    }
    if (components.messages !== manifest.wireMessagesHash && channels.messages.status === "transcript-derived-match") {
      channels.messages = diagnostic(
        "transcript-derived-drift",
        undefined,
        "derived base messages match neither the final wire message hash nor the recorded base hash",
      );
    }
  }
  return { call, reconstructedFingerprint, fingerprintStatus };
}

/**
 * Reconstruct provider requests directly from session events and request-input
 * artifacts. `cwd` controls fingerprint path normalization; `artifactStoreDir`
 * may be supplied explicitly when replaying a copied transcript away from the
 * original project-state layout.
 */
export async function reconstructProviderRequestsOffline(
  events: readonly Event[],
  opts: { cwd?: string; artifactStoreDir?: string } = {},
): Promise<OfflineRequestReconstructionResult> {
  const sourceCwd = opts.cwd ?? inferCwd(events);
  const artifactStoreDir = opts.artifactStoreDir ?? (sourceCwd ? projectStatePath(sourceCwd, "artifacts") : undefined);
  const store = artifactStoreDir ? new ArtifactStore(artifactStoreDir) : undefined;
  const requests: OfflineRequestReconstruction[] = [];
  let callIndex = 0;

  for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
    const event = events[eventIndex]!;
    if (event.type !== "request_input") continue;
    const manifest = event as RequestInputEvent;
    const channels = channelEntries();
    const artifactReads = new Map<string, ArtifactReadOk | ArtifactReadErr | undefined>();
    const refs = [
      manifest.systemPromptArtifactRef,
      manifest.toolsArtifactRef,
      manifest.controlsArtifactRef,
      manifest.messagesArtifactRef,
      manifest.generatedSuffixArtifactRef,
      manifest.nativePrefixArtifactRef,
    ].filter((ref): ref is string => typeof ref === "string");
    if (store) {
      for (const ref of new Set(refs)) artifactReads.set(ref, await readArtifact(store, ref));
    }

    const readFor = (ref: string | undefined): ArtifactReadOk | ArtifactReadErr | undefined => (ref ? artifactReads.get(ref) : undefined);
    const artifactChannels = readRequestChannelArtifacts({
      manifest,
      store,
      channels,
      readFor,
      events,
      eventIndex,
      sourceCwd,
    });
    const { call, reconstructedFingerprint, fingerprintStatus } = assembleReconstructedCall({
      manifest,
      artifacts: artifactChannels,
      channels,
      sourceCwd,
    });

    const badChannels = Object.values(channels).filter(
      (c) => c.status === "missing-artifact" || c.status === "invalid-artifact" || c.status === "unavailable" || c.status === "transcript-derived-drift",
    );
    const status = badChannels.length === 0 && fingerprintStatus === "match" ? "exact" : call ? "partial" : "unreconstructable";
    requests.push({
      callIndex,
      eventIndex,
      inputFingerprint: manifest.inputFingerprint,
      ...(reconstructedFingerprint ? { reconstructedFingerprint } : {}),
      fingerprintStatus,
      status,
      channels,
      ...(call ? { call } : {}),
      ...(artifactChannels.providerConfig !== undefined ? { providerConfig: artifactChannels.providerConfig } : {}),
    });
    callIndex++;
  }

  return {
    version: 1,
    ...(artifactStoreDir ? { artifactStoreDir } : {}),
    requests,
  };
}

/** Strip host-only reconstruction diagnostics down to manifest-like rows for
 * the existing replay inspector/export comparator. */
export function manifestsForRequestInspection(events: readonly Event[]): ProviderRequestInputManifestLike[] {
  return events.filter((e): e is RequestInputEvent => e.type === "request_input");
}

/** Return only reconstructed calls, in provider-call order. Partial calls are
 * included: callers must inspect the reconstruction diagnostics rather than
 * treating presence as proof of exactness. */
export function reconstructedCalls(result: OfflineRequestReconstructionResult): StreamChatOptions[] {
  return result.requests.flatMap((request) => (request.call ? [request.call] : []));
}

/** Serializable wire/export view of an offline reconstruction. */
export function offlineRequestWireSnapshot(request: OfflineRequestReconstruction) {
  return request.call ? snapshotProviderRequestWire(request.call) : undefined;
}

/** Remote implementations of the Session model/provider and modes domains. */

import type { AgentMode, ReasoningEffort, SessionModelDomain, SessionModesDomain } from "@codepilot/core";
import type { OutputStyle } from "@codepilot/core";
import type { WireClient } from "@codepilot/protocol/wire-client";

/** Mutable mirror of the server-owned generation settings, updated after
 * every successful mutation RPC and from `model`/`mode` events. */
export interface RemoteGenerationMirror {
  model: string;
  providerId: string | undefined;
  reasoningEffort: ReasoningEffort | undefined;
  mode: AgentMode;
}

export function createRemoteModelDomain(opts: { sessionId: () => string; wire: WireClient; mirror: RemoteGenerationMirror }): SessionModelDomain {
  const { wire, mirror } = opts;
  const sessionId = opts.sessionId;
  return {
    getModel: () => mirror.model,
    async setModel(model, providerId) {
      const res = await wire.sessionModelsSet({
        sessionId: sessionId(),
        model,
        ...(providerId !== undefined ? { providerId } : {}),
      });
      mirror.model = res.model ?? model;
      mirror.providerId = res.providerId ?? providerId;
      if (res.reasoningEffort !== undefined) mirror.reasoningEffort = res.reasoningEffort;
    },
    getProviderId: () => mirror.providerId,
    async setProvider(providerId, model) {
      const res = await wire
        .sessionModelsSet({
          sessionId: sessionId(),
          providerId,
          model: model ?? mirror.model,
        })
        .catch(() => ({
          model: model ?? mirror.model,
          providerId,
          reasoningEffort: undefined,
        }));
      mirror.model = res.model ?? model ?? mirror.model;
      mirror.providerId = res.providerId ?? providerId;
    },
    async setEndpoint(endpoint) {
      const res = await wire.sessionModelsSet({
        sessionId: sessionId(),
        model: endpoint.model,
        ...(endpoint.providerId !== undefined ? { providerId: endpoint.providerId } : {}),
      });
      mirror.model = res.model ?? endpoint.model;
      mirror.providerId = res.providerId ?? endpoint.providerId;
    },
    mergeProviders() {
      // Provider presets live in the server's config; a remote client cannot
      // mutate them here. No-op — the picker works through setProvider RPCs.
    },
    getReasoningEffort: () => mirror.reasoningEffort,
    async setReasoningEffort(effort) {
      if (!mirror.model) {
        mirror.reasoningEffort = effort;
        return;
      }
      const res = await wire.sessionModelsSetReasoningEffort({
        sessionId: sessionId(),
        reasoningEffort: effort ?? null,
      });
      mirror.reasoningEffort = res.reasoningEffort;
    },
  };
}

export function createRemoteModesDomain(opts: { sessionId: () => string; wire: WireClient; mirror: RemoteGenerationMirror }): SessionModesDomain {
  const { wire, mirror } = opts;
  const sessionId = opts.sessionId;
  let outputStyle: OutputStyle = "concise";
  return {
    getAgentMode: () => mirror.mode,
    async setAgentMode(mode) {
      await wire.sessionModesSet({ sessionId: sessionId(), mode }).catch(() => {});
      mirror.mode = mode;
    },
    getOutputStyle: () => outputStyle,
    async setOutputStyle(style) {
      // Output style is a local rendering/posture preference; the server does
      // not expose it over the wire. Mirror client-side only.
      outputStyle = style;
    },
  };
}

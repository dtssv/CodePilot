/** Remote implementation of the Session compaction domain. */

import type { SessionCompactionDomain, SessionContextReport } from "@codepilot/core";
import type { FeatureKey } from "@codepilot/protocol";
import type { WireClient } from "@codepilot/protocol/wire-client";

export function createRemoteCompactionDomain(opts: {
  sessionId: () => string;
  wire: WireClient;
  hasFeature: (feature: FeatureKey) => boolean;
  fallbackReport: () => SessionContextReport;
}): SessionCompactionDomain {
  let pinnedMessages: string[] = [];
  const sessionId = opts.sessionId;
  const wire = opts.wire;
  return {
    async compact(focus) {
      const params = {
        sessionId: sessionId(),
        ...(focus !== undefined ? { focus } : {}),
      };
      await wire.sessionCompactionCompact(params);
    },
    async clearWorkingContext(reason) {
      const params = {
        sessionId: sessionId(),
        ...(reason !== undefined ? { reason } : {}),
      };
      const res = await wire.sessionCompactionClear(params);
      return res.cleared;
    },
    async pinMessage(messageId, pinned = true) {
      const params = { sessionId: sessionId(), messageId, pinned };
      const res = await wire.sessionCompactionPinMessage(params);
      if (res.ok) pinnedMessages = res.pinned;
      return res.ok;
    },
    pinnedMessageIds: () => [...pinnedMessages],
    async contextReport() {
      try {
        return await wire.sessionCompactionReport({ sessionId: sessionId() });
      } catch {
        return opts.fallbackReport();
      }
    },
    async preciseContextCount() {
      try {
        return await wire.sessionCompactionCountPrecise({
          sessionId: sessionId(),
        });
      } catch {
        return null;
      }
    },
  };
}

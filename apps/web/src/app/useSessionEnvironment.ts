// Shared session-environment chip data hook: server-computed composite,
// formatted through the ui-kit projection so every surface phrases the
// posture identically. Refetches when the session changes or a run settles
// — preset/model switches are user actions followed by activity, so the
// settle edge is what refreshes their display.

import { useEffect, useState } from "react";
import { environmentHeaderLine } from "@codepilot/ui-kit";
import type { CodepilotClient } from "../protocol/client.js";

export function useSessionEnvironment(
  client: CodepilotClient,
  sessionId: string | null | undefined,
  status: string,
): string | null {
  const [line, setLine] = useState<string | null>(null);
  useEffect(() => {
    if (!sessionId) {
      setLine(null);
      return;
    }
    let cancelled = false;
    client
      .getEnvironment(sessionId)
      .then((env) => {
        if (!cancelled) setLine(environmentHeaderLine(env));
      })
      .catch(() => {
        if (!cancelled) setLine(null);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, sessionId, status]);
  return line;
}

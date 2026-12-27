// Process-wide GitHub Copilot device-flow state, mirroring the MCP OAuth shape:
// `start` hands back a user code + verification URL, `status` is polled by the
// UI, `cancel` aborts. Copilot is a single provider, so one flow runs per daemon.

import { CopilotAuthError, pollCopilotDeviceFlow, startCopilotDeviceFlow, type CopilotAuthResult, type CopilotDeviceCode } from "@codepilot/core";
import type { CopilotAuthSnapshot } from "./wireTypes.js";

export type { CopilotAuthSnapshot, CopilotAuthState } from "./wireTypes.js";

interface Entry extends CopilotAuthSnapshot {
  controller?: AbortController | undefined;
  running?: Promise<void> | undefined;
}

/** One entry per daemon: the flow always targets the `copilot` provider. */
let entry: Entry = { state: "idle" };

export function getCopilotAuthSnapshot(): CopilotAuthSnapshot {
  const { state, userCode, verificationUri, expiresIn, error } = entry;
  return { state, userCode, verificationUri, expiresIn, error };
}

interface StartCopilotAuthOptions {
  /** Persists the minted token; injected so the handler owns config writes. */
  onToken: (accessToken: string) => Promise<void>;
  /** Optional callback receiving full auth metadata including expiry and refresh token. */
  onAuthResult?: ((result: CopilotAuthResult) => Promise<void>) | undefined;
  clientId?: string | undefined;
}

/**
 * Begin the device flow. Resolves as soon as the user code is known — the
 * token poll continues in the background so the UI can show the code right
 * away. `status` reports the outcome.
 */
export async function startCopilotAuth(opts: StartCopilotAuthOptions): Promise<CopilotAuthSnapshot> {
  // A second start while one is pending just re-reports the live code.
  if (entry.state === "pending" && entry.userCode) return getCopilotAuthSnapshot();
  cancelCopilotAuth();

  const controller = new AbortController();
  let code: CopilotDeviceCode;
  try {
    code = await startCopilotDeviceFlow({ clientId: opts.clientId });
  } catch (err) {
    entry = { state: "error", error: (err as Error).message };
    return getCopilotAuthSnapshot();
  }

  const next: Entry = {
    state: "pending",
    userCode: code.userCode,
    verificationUri: code.verificationUri,
    expiresIn: code.expiresIn,
    controller,
  };
  entry = next;
  next.running = (async () => {
    try {
      const result = await pollCopilotDeviceFlow(code, {
        clientId: opts.clientId,
        signal: controller.signal,
      });
      if (entry !== next) return; // superseded or cancelled
      await opts.onToken(result.accessToken);
      if (opts.onAuthResult) await opts.onAuthResult(result);
      if (entry !== next) return;
      entry = { state: "authorized" };
    } catch (err) {
      if (entry !== next) return;
      // A cancel is not an error the UI should shout about.
      const cancelled = err instanceof CopilotAuthError && (err as { code?: string }).code === "cancelled";
      entry = cancelled ? { state: "idle" } : { state: "error", error: err instanceof Error ? err.message : String(err) };
    }
  })();
  // The poll outlives this request; a caller waiting on it would hang the RPC.
  void next.running;
  return getCopilotAuthSnapshot();
}

/** Abort a pending flow and return to idle. Safe to call at any time. */
export function cancelCopilotAuth(): CopilotAuthSnapshot {
  const prev = entry;
  entry = { state: "idle" };
  try {
    prev.controller?.abort();
  } catch {
    /* already gone */
  }
  return getCopilotAuthSnapshot();
}

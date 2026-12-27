// Process-wide device-flow host generalized across the subscription providers
// that sign in by RFC 8628 (Kimi, xAI today; Copilot keeps its dedicated
// legacy surface because the settings UI consumes it). One flow runs per
// provider; `start` hands back the user code + verification URL immediately,
// the token poll continues in the background, `status` is polled by clients,
// `cancel` aborts. Device codes can be entered on any device — unlike
// browser-loopback flows this works for remote sessions unchanged.

import {
  pollKimiDeviceAuthorization,
  pollXaiDeviceAuthorization,
  saveKimiCredential,
  saveXaiCredential,
  startKimiDeviceAuthorization,
  startXaiDeviceAuthorization,
  type KimiCredential,
  type XaiCredential,
} from "@codepilot/core";

export interface DeviceAuthSnapshot {
  state: "idle" | "pending" | "authorized" | "error";
  providerId: string;
  userCode?: string | undefined;
  verificationUri?: string | undefined;
  expiresIn?: number | undefined;
  error?: string | undefined;
}

interface Entry extends DeviceAuthSnapshot {
  controller?: AbortController | undefined;
  running?: Promise<void> | undefined;
}

interface DeviceFlowStart {
  userCode: string;
  verificationUri: string;
  expiresIn?: number | undefined;
  poll: (signal: AbortSignal) => Promise<unknown>;
  /** The credential shape is provider-specific; the flow host never reads it —
   * persistence is the adapter pair's own business. */
  save: (credential: never) => void;
  accessOf: (credential: never) => string;
}

interface ProviderDeviceFlow {
  begin: (signal: AbortSignal) => Promise<DeviceFlowStart>;
}

const DEVICE_FLOW_PROVIDERS: Record<string, ProviderDeviceFlow> = {
  kimi: {
    begin: async (signal) => {
      const device = await startKimiDeviceAuthorization(signal);
      return {
        userCode: device.userCode,
        verificationUri: device.verificationUriComplete,
        expiresIn: device.expiresInSeconds,
        poll: (s) => pollKimiDeviceAuthorization(device, s),
        save: (credential: KimiCredential) => saveKimiCredential(credential),
        accessOf: (credential: KimiCredential) => credential.access,
      } as DeviceFlowStart;
    },
  },
  xai: {
    begin: async (signal) => {
      const device = await startXaiDeviceAuthorization(signal);
      return {
        userCode: device.userCode,
        verificationUri: device.verificationUriComplete ?? device.verificationUri,
        expiresIn: device.expiresInSeconds,
        poll: (s) => pollXaiDeviceAuthorization(device, s),
        save: (credential: XaiCredential) => saveXaiCredential(credential),
        accessOf: (credential: XaiCredential) => credential.access,
      } as DeviceFlowStart;
    },
  },
};

const entries = new Map<string, Entry>();

export function isDeviceFlowProvider(providerId: string): boolean {
  return providerId in DEVICE_FLOW_PROVIDERS;
}

export function getDeviceAuthSnapshot(providerId: string): DeviceAuthSnapshot {
  const entry = entries.get(providerId);
  if (!entry) return { state: "idle", providerId };
  const { state, userCode, verificationUri, expiresIn, error } = entry;
  return { state, providerId, userCode, verificationUri, expiresIn, error };
}

interface StartDeviceAuthOptions {
  providerId: string;
  /** Persists the minted access token as the provider preset's apiKey. */
  onToken: (providerId: string, accessToken: string) => Promise<void>;
}

/** Begin the device flow for one provider. Resolves as soon as the user code
 * is known — the token poll continues in the background and the snapshot
 * reports the outcome. The OAuth bundle (refresh token included) is saved
 * before the access token persists, so a crash mid-flow never strands a key
 * without its refresh half. */
export async function startDeviceAuth(opts: StartDeviceAuthOptions): Promise<DeviceAuthSnapshot> {
  const provider = DEVICE_FLOW_PROVIDERS[opts.providerId];
  if (!provider) throw new Error(`provider "${opts.providerId}" has no device-flow sign-in`);
  const existing = entries.get(opts.providerId);
  if (existing?.state === "pending" && existing.userCode) return getDeviceAuthSnapshot(opts.providerId);
  cancelDeviceAuth(opts.providerId);

  const controller = new AbortController();
  let started: DeviceFlowStart;
  try {
    started = await provider.begin(controller.signal);
  } catch (err) {
    entries.set(opts.providerId, {
      state: "error",
      providerId: opts.providerId,
      error: (err as Error).message,
    });
    return getDeviceAuthSnapshot(opts.providerId);
  }

  const entry: Entry = {
    state: "pending",
    providerId: opts.providerId,
    userCode: started.userCode,
    verificationUri: started.verificationUri,
    expiresIn: started.expiresIn,
    controller,
  };
  entries.set(opts.providerId, entry);

  entry.running = (async () => {
    try {
      const credential = await started.poll(controller.signal);
      started.save(credential as never);
      await opts.onToken(opts.providerId, started.accessOf(credential as never));
      const cur = entries.get(opts.providerId);
      if (cur === entry)
        entries.set(opts.providerId, {
          state: "authorized",
          providerId: opts.providerId,
        });
    } catch (err) {
      const cur = entries.get(opts.providerId);
      if (cur === entry) {
        entries.set(
          opts.providerId,
          controller.signal.aborted
            ? { state: "idle", providerId: opts.providerId }
            : {
                state: "error",
                providerId: opts.providerId,
                error: (err as Error).message,
              },
        );
      }
    }
  })();
  entry.running.catch(() => undefined);
  return getDeviceAuthSnapshot(opts.providerId);
}

export function cancelDeviceAuth(providerId: string): DeviceAuthSnapshot {
  const entry = entries.get(providerId);
  if (entry?.controller) entry.controller.abort();
  entries.set(providerId, { state: "idle", providerId });
  return getDeviceAuthSnapshot(providerId);
}

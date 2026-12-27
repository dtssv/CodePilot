// Plugin runtime ownership: consent, UI mediation, watchers, and context transform.

import type { PluginTrustGate } from "@codepilot/plugins/types.js";
import type { PluginUiHost } from "@codepilot/plugins/uiHost.js";
export type PluginContextTransform = (
  view: import("@codepilot/contracts/chatProvider.js").ProviderMessage[],
) => import("@codepilot/contracts/chatProvider.js").ProviderMessage[];

export class PluginState {
  #trust: PluginTrustGate | undefined;
  #uiAllowed: Record<string, boolean> | undefined;
  #uiHost: PluginUiHost | undefined;
  #transform: PluginContextTransform | undefined;
  #watcher: { close(): Promise<void> } | null = null;

  constructor(opts?: {
    trust?: PluginTrustGate | undefined;
    uiAllowed?: Record<string, boolean> | undefined;
  }) {
    this.#trust = opts?.trust;
    this.#uiAllowed = opts?.uiAllowed;
  }

  trust(): PluginTrustGate | undefined {
    return this.#trust;
  }

  setTrust(value: PluginTrustGate | undefined): void {
    this.#trust = value;
  }

  uiAllowed(): Readonly<Record<string, boolean>> | undefined {
    return this.#uiAllowed ? { ...this.#uiAllowed } : undefined;
  }

  setUiAllowed(value: Record<string, boolean> | undefined): void {
    this.#uiAllowed = value;
  }

  uiHost(): PluginUiHost | undefined {
    return this.#uiHost;
  }

  setUiHost(value: PluginUiHost | undefined): void {
    this.#uiHost = value;
  }

  contextTransform(): PluginContextTransform | undefined {
    return this.#transform;
  }

  setContextTransform(value: PluginContextTransform | undefined): void {
    this.#transform = value;
  }

  watcher(): { close(): Promise<void> } | null {
    return this.#watcher;
  }

  setWatcher(value: { close(): Promise<void> } | null): void {
    this.#watcher = value;
  }
}

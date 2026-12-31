import { MediaLimitStore } from "@codepilot/agentloop/mediaLimit.js";
import type { MediaBounds } from "@codepilot/contracts/provider.js";

/** State slots shared by the session state owner: per-route media budgets and
 * the pending always-grant basis consumed by pending-batch unlock. */
export abstract class SessionStateSlots {
  abstract readonly id: string;
  /** Learned route/session media caps and payload byte budgets. */
  readonly mediaLimits = new MediaLimitStore();
  private _mediaRouteKey: string | undefined;
  get mediaRouteKey(): string | undefined {
    return this._mediaRouteKey;
  }
  setMediaRouteKey(value: string): void {
    this._mediaRouteKey = value;
  }
  mediaBounds(): MediaBounds | undefined {
    return this._mediaRouteKey ? this.mediaLimits.bounds(this.id, this._mediaRouteKey) : undefined;
  }
  private _pendingAlwaysBasis: { toolName: string; input: unknown; escalation: boolean } | undefined;
  setPendingAlwaysBasis(basis: { toolName: string; input: unknown; escalation: boolean } | undefined): void {
    this._pendingAlwaysBasis = basis;
  }
  takePendingAlwaysBasis(): { toolName: string; input: unknown; escalation: boolean } | undefined {
    const basis = this._pendingAlwaysBasis;
    this._pendingAlwaysBasis = undefined;
    return basis;
  }
}

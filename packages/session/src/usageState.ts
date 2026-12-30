// Usage and cache-attribution ownership for a session.

import type { CacheTurn } from "@codepilot/context/cacheStats.js";

export class UsageState {
  #lastInput = 0;
  #anchor: { input: number; eventCount: number; mediaSaving?: number } | null = null;
  #turns: CacheTurn[] = [];
  #contextChanged = false;
  #nativeAdoptionPending = false;
  #rateLimit:
    | {
        requestsRemaining?: number | undefined;
        tokensRemaining?: number | undefined;
        resetsInSeconds?: number | undefined;
      }
    | undefined;
  #warmTimer: ReturnType<typeof setTimeout> | null = null;
  #warmAbort: AbortController | null = null;
  #continuationProb = 0.3;

  lastInputTokens(): number {
    return this.#lastInput;
  }

  setLastInputTokens(value: number): void {
    this.#lastInput = value;
  }

  anchor(): { input: number; eventCount: number; mediaSaving?: number } | null {
    return this.#anchor;
  }

  setAnchor(value: { input: number; eventCount: number; mediaSaving?: number } | null): void {
    this.#anchor = value;
  }

  cacheTurns(): readonly CacheTurn[] {
    return [...this.#turns];
  }

  replaceCacheTurns(turns: readonly CacheTurn[]): void {
    this.#turns = [...turns];
  }

  pushCacheTurn(turn: CacheTurn): void {
    this.#turns.push(turn);
  }

  contextChanged(): boolean {
    return this.#contextChanged;
  }

  setContextChanged(value: boolean): void {
    this.#contextChanged = value;
  }

  rateLimit():
    | {
        requestsRemaining?: number | undefined;
        tokensRemaining?: number | undefined;
        resetsInSeconds?: number | undefined;
      }
    | undefined {
    return this.#rateLimit;
  }

  setRateLimit(
    value:
      | {
          requestsRemaining?: number | undefined;
          tokensRemaining?: number | undefined;
          resetsInSeconds?: number | undefined;
        }
      | undefined,
  ): void {
    this.#rateLimit = value;
  }

  warmTimer(): ReturnType<typeof setTimeout> | null {
    return this.#warmTimer;
  }

  setWarmTimer(value: ReturnType<typeof setTimeout> | null): void {
    this.#warmTimer = value;
  }

  warmAbort(): AbortController | null {
    return this.#warmAbort;
  }

  setWarmAbort(value: AbortController | null): void {
    this.#warmAbort = value;
  }

  continuationProb(): number {
    return this.#continuationProb;
  }

  setContinuationProb(value: number): void {
    this.#continuationProb = value;
  }

  resetMeasurement(): void {
    this.#lastInput = 0;
    this.#anchor = null;
  }

  markContextChanged(): void {
    this.#contextChanged = true;
    this.resetMeasurement();
  }

  /** Record that a provider-native compaction window was adopted during the
   * current request: the usage reported for that request measured the
   * pre-compaction prompt and must not anchor the next request's estimate. */
  markNativeAdoption(): void {
    this.#nativeAdoptionPending = true;
  }

  consumeNativeAdoption(): boolean {
    const pending = this.#nativeAdoptionPending;
    this.#nativeAdoptionPending = false;
    return pending;
  }
}

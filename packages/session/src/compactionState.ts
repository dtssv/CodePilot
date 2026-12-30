// Compaction ownership: precompute cache, circuit breaker, and dropped-path memory.

import { pathKey } from "@codepilot/platform/configPaths.js";

export class CompactionState {
  #dropped = new Set<string>();
  #precompact: import("./sessionCompaction.js").PrecompactCache = null;
  #inFlight = false;
  #inFlightPromise: Promise<void> | null = null;
  #inFlightKind: "native" | "local" | null = null;
  #abort: AbortController | null = null;
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #failStreak = 0;
  #noopStreak = 0;
  #disabled = false;
  #instructions: string | null | undefined = undefined;
  #nativeWindow: import("./nativeCompaction.js").NativeCompactionWindow | null = null;
  #nativeMechanismDisabled = new Map<string, { trigger?: boolean; endpoint?: boolean }>();

  /** Learned per-endpoint mechanism rejections (unsupported gateway parameter
   * or missing compact endpoint). Scoped by producer identity so switching
   * model/endpoint re-probes the new route. */
  nativeMechanismDisabled(identity: string, mechanism: "trigger" | "endpoint"): boolean {
    return this.#nativeMechanismDisabled.get(identity)?.[mechanism] === true;
  }

  disableNativeMechanism(identity: string, mechanism: "trigger" | "endpoint"): void {
    const current = this.#nativeMechanismDisabled.get(identity) ?? {};
    if (current[mechanism]) return;
    current[mechanism] = true;
    this.#nativeMechanismDisabled.set(identity, current);
    if (this.#nativeMechanismDisabled.size > 32) {
      const oldest = this.#nativeMechanismDisabled.keys().next().value;
      if (oldest !== undefined) this.#nativeMechanismDisabled.delete(oldest);
    }
  }

  nativeWindow(): import("./nativeCompaction.js").NativeCompactionWindow | null {
    return this.#nativeWindow;
  }

  setNativeWindow(value: import("./nativeCompaction.js").NativeCompactionWindow | null): void {
    this.#nativeWindow = value;
  }

  droppedPaths(): ReadonlySet<string> {
    return new Set(this.#dropped);
  }

  hasDroppedPath(path: string): boolean {
    return this.#dropped.has(pathKey(path));
  }

  addDroppedPath(path: string): void {
    this.#dropped.add(pathKey(path));
  }

  addDroppedPaths(paths: Iterable<string>): void {
    for (const path of paths) this.#dropped.add(pathKey(path));
  }

  deleteDroppedPath(path: string): boolean {
    return this.#dropped.delete(pathKey(path));
  }

  clearDroppedPaths(): void {
    this.#dropped.clear();
  }

  precompact(): import("./sessionCompaction.js").PrecompactCache {
    return this.#precompact;
  }

  setPrecompact(value: import("./sessionCompaction.js").PrecompactCache): void {
    this.#precompact = value;
  }

  takePrecompact(): import("./sessionCompaction.js").PrecompactCache {
    const held = this.#precompact;
    this.#precompact = null;
    return held;
  }

  inFlight(): boolean {
    return this.#inFlight;
  }

  setInFlight(value: boolean): void {
    this.#inFlight = value;
  }

  /** Promise for an in-flight background native compaction, so the next
   * prompt can await/reuse its window instead of racing it. */
  inFlightPromise(): Promise<void> | null {
    return this.#inFlightPromise;
  }

  setInFlightPromise(value: Promise<void> | null, kind: "native" | "local" | null = null): void {
    this.#inFlightPromise = value;
    this.#inFlightKind = value ? kind : null;
  }

  inFlightKind(): "native" | "local" | null {
    return this.#inFlightKind;
  }

  abort(): AbortController | null {
    return this.#abort;
  }

  setAbort(value: AbortController | null): void {
    this.#abort = value;
  }

  idleTimer(): ReturnType<typeof setTimeout> | null {
    return this.#idleTimer;
  }

  setIdleTimer(value: ReturnType<typeof setTimeout> | null): void {
    this.#idleTimer = value;
  }

  failStreak(): number {
    return this.#failStreak;
  }

  setFailStreak(value: number): void {
    this.#failStreak = value;
  }

  bumpFailStreak(): number {
    this.#failStreak += 1;
    return this.#failStreak;
  }

  noopStreak(): number {
    return this.#noopStreak;
  }

  bumpNoopStreak(): number {
    this.#noopStreak += 1;
    return this.#noopStreak;
  }

  disabled(): boolean {
    return this.#disabled;
  }

  setDisabled(value: boolean): void {
    this.#disabled = value;
  }

  resetBreaker(): void {
    this.#failStreak = 0;
    this.#noopStreak = 0;
    this.#disabled = false;
  }

  instructions(): string | null | undefined {
    return this.#instructions;
  }

  setInstructions(value: string | null | undefined): void {
    this.#instructions = value;
  }
}

// Compaction ownership: precompute cache, circuit breaker, and dropped-path memory.

export class CompactionState {
  #dropped = new Set<string>();
  #precompact: import("./sessionCompaction.js").PrecompactCache = null;
  #inFlight = false;
  #abort: AbortController | null = null;
  #failStreak = 0;
  #noopStreak = 0;
  #disabled = false;
  #instructions: string | null | undefined = undefined;

  droppedPaths(): ReadonlySet<string> {
    return new Set(this.#dropped);
  }

  hasDroppedPath(path: string): boolean {
    return this.#dropped.has(path);
  }

  addDroppedPath(path: string): void {
    this.#dropped.add(path);
  }

  addDroppedPaths(paths: Iterable<string>): void {
    for (const path of paths) this.#dropped.add(path);
  }

  deleteDroppedPath(path: string): boolean {
    return this.#dropped.delete(path);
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

  abort(): AbortController | null {
    return this.#abort;
  }

  setAbort(value: AbortController | null): void {
    this.#abort = value;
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

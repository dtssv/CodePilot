/** Warm a lazy chunk without blocking or surfacing load errors. */
export function preload(loader: () => Promise<unknown>): void {
  void loader().catch(() => undefined);
}

// Loads the prebuilt kernel-lock addon. The lock is an open file descriptor;
// the kernel releases it when the holder exits. Missing addon fails closed.

import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type FlockHandle = object;

type FlockAddon = {
  tryLock(path: string): FlockHandle | null;
  unlock(handle: FlockHandle): void;
};

let cached: FlockAddon | undefined;

function candidates(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const name = `${process.platform}-${process.arch}`;
  const file = "session_flock.node";
  return [
    join(here, "..", "prebuilds", name, file),
    join(here, "prebuilds", name, file),
    join(dirname(process.execPath), "prebuilds", name, file),
    join(dirname(process.execPath), file),
  ];
}

export function loadSessionFlock(): FlockAddon {
  if (cached) return cached;
  const require = createRequire(import.meta.url);
  const tried: string[] = [];
  for (const path of candidates()) {
    tried.push(path);
    if (!existsSync(path)) continue;
    cached = require(path) as FlockAddon;
    return cached;
  }
  throw new Error(`session flock addon is missing; tried ${tried.join(", ")}`);
}

export function tryKernelLock(path: string): FlockHandle | null {
  return loadSessionFlock().tryLock(path);
}

export function unlockKernelLock(handle: FlockHandle): void {
  loadSessionFlock().unlock(handle);
}

// Plugin file watching for hot reload during development. Watches the plugin
// roots (user + project), debounces editor write bursts, and fires exactly
// when the trust-relevant bytes of some plugin tree actually change — the
// fingerprint is the same tree content hash the consent gate uses, so a
// no-op write or an editor's atomic-save dance never triggers a spurious
// reload, and a real change always does.
//
// Security posture: the watcher itself is NOT a trust decision. It only
// detects change; the reload it triggers re-runs discovery with the consent
// gate in force, so an edit that drifts the content hash drops the plugin's
// executable surfaces until re-approval. Watching can never widen what loads.

import { existsSync, readdirSync, statSync, watch as fsWatch } from "node:fs";
import { join } from "node:path";
import { watch as chokidarWatch } from "chokidar";
import { pluginTreeContentHash } from "./pluginsTrust.js";

/** Minimal watcher surface the debounce layer needs — chokidar's FSWatcher
 * and the native recursive adapter both satisfy it. */
interface WatcherAdapter {
  once(event: "ready", cb: () => void): void;
  on(event: "all" | "error", cb: (...args: unknown[]) => void): void;
  close(): Promise<void> | void;
}

/** Native recursive fs.watch — the default where it is first-class
 * (win32/darwin). Besides using fewer OS handles, it avoids a defect of
 * per-directory watching on Windows: when a watched subdirectory is deleted,
 * chokidar's per-directory handle dies with an EPERM raised inside the
 * native binding callback — an uncatchable process-level exception. The
 * recursive handle reports the removal as ordinary events instead. */
function nativeRecursiveWatcher(roots: string[]): WatcherAdapter {
  const listeners: { all: Array<() => void>; error: Array<() => void> } = {
    all: [],
    error: [],
  };
  const readyCallbacks: Array<() => void> = [];
  const subs: Array<{ close(): void }> = [];
  for (const root of roots) {
    try {
      const w = fsWatch(root, { recursive: true }, () => {
        for (const cb of listeners.all) cb();
      });
      w.on("error", () => {
        for (const cb of listeners.error) cb();
      });
      // Recursive native watchers must not hold the process open on their
      // own — same contract as the debounce timer's unref.
      if (typeof w.unref === "function") w.unref();
      subs.push(w);
    } catch {
      /* a root that cannot be attached contributes no events */
    }
  }
  // There is no scan phase to wait for. Reported on the next tick because
  // consumers subscribe after construction.
  const readyTimer = setTimeout(() => {
    for (const cb of readyCallbacks.splice(0)) cb();
  }, 0);
  if (typeof readyTimer.unref === "function") readyTimer.unref();
  return {
    once(event, cb) {
      if (event === "ready") readyCallbacks.push(cb);
    },
    on(event, cb) {
      if (event === "all") listeners.all.push(cb as () => void);
      else listeners.error.push(cb as () => void);
    },
    close() {
      clearTimeout(readyTimer);
      for (const w of subs) {
        try {
          w.close();
        } catch {
          /* close is best-effort */
        }
      }
    },
  };
}

/** chokidar-backed adapter — the Linux path (no native recursive inotify)
 * and the polling escape hatch everywhere. */
function chokidarAdapter(roots: string[], usePolling: boolean): WatcherAdapter {
  return chokidarWatch(roots, {
    ignoreInitial: true,
    usePolling,
    // depth: plugin trees can nest arbitrarily (runtime modules import
    // siblings in subfolders) — no depth cap, the trees are small.
    persistent: false,
  }) as unknown as WatcherAdapter;
}

/** Choose the watcher implementation. Recursive native watching is
 * first-class on win32/darwin; Linux inotify has no recursive mode, so
 * chokidar's portable machinery watches there. Polling forces chokidar
 * everywhere — it is chokidar's feature, not the platform's. */
function defaultWatcherFactory(roots: string[], usePolling: boolean): WatcherAdapter {
  if (!usePolling && (process.platform === "win32" || process.platform === "darwin")) {
    return nativeRecursiveWatcher(roots);
  }
  return chokidarAdapter(roots, usePolling);
}

/** FSEvents attaches on its own thread and never says when it is live. */
const ATTACH_GRACE_MS = 1_000;

export interface PluginWatchHandle {
  /** Resolves once the watcher is attached. Changes made after this point are
   * always reported, though possibly only by the catch-up check. */
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

export interface PluginWatchOptions {
  /** Plugin root directories (each immediate subdirectory is one plugin).
   * Non-existent roots are skipped — they contribute nothing to discovery
   * either. */
  roots: string[];
  /** Quiet-period debounce in ms. Default 300 — long enough to swallow a
   * multi-file save burst, short enough to feel instant in the dev loop. */
  debounceMs?: number | undefined;
  /** chokidar usePolling — the escape hatch for network drives and the
   * filesystems whose events are unreliable (documented Windows pain). */
  usePolling?: boolean | undefined;
  /** Fired once per quiet period in which at least one plugin tree's content
   * fingerprint actually changed. Receives the names of the changed plugin
   * directories (across all roots) for logging and notices. */
  onChange: (changedPlugins: string[]) => void;
  /** Test seam: replace the chokidar watcher factory. */
  watcherFactory?: typeof chokidarWatch | undefined;
}

/** Fingerprint of one plugin root: immediate subdirectory name → tree content
 * hash. Files directly at the root (`.trust.json` bookkeeping) are not plugin
 * content and never contribute — approval writes must not read as changes. */
function fingerprintRoot(root: string): Map<string, string> {
  const out = new Map<string, string>();
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of entries) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    out.set(`${root}/${name}`, pluginTreeContentHash(dir));
  }
  return out;
}

export function startPluginWatcher(opts: PluginWatchOptions): PluginWatchHandle {
  const debounceMs = opts.debounceMs ?? 300;
  const roots = opts.roots.filter((r) => {
    try {
      return existsSync(r) && statSync(r).isDirectory();
    } catch {
      return false;
    }
  });

  // Baseline snapshot at construction: everything already on disk is the
  // state the session loaded with, so only drift from here is a change.
  let fingerprint = new Map<string, string>();
  for (const root of roots) {
    for (const [k, v] of fingerprintRoot(root)) fingerprint.set(k, v);
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const fire = (): void => {
    if (closed) return;
    const next = new Map<string, string>();
    for (const root of roots) {
      for (const [k, v] of fingerprintRoot(root)) next.set(k, v);
    }
    const changed: string[] = [];
    for (const [key, hash] of next) {
      if (fingerprint.get(key) !== hash) changed.push(key);
    }
    for (const key of fingerprint.keys()) {
      if (!next.has(key)) changed.push(key);
    }
    fingerprint = next;
    if (changed.length === 0) return; // spurious events — bytes identical
    // Report plugin directory names, not root-qualified internals.
    const names = [...new Set(changed.map((k) => k.split("/").pop() ?? k))].sort();
    opts.onChange(names);
  };

  const schedule = (): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try {
        fire();
      } catch {
        /* a fingerprinting failure must never kill the watcher */
      }
    }, debounceMs);
    // The debounce timer must not hold the process open on its own.
    if (typeof timer.unref === "function") timer.unref();
  };

  const watcher: WatcherAdapter = opts.watcherFactory
    ? (opts.watcherFactory(roots, {
        ignoreInitial: true,
        usePolling: opts.usePolling === true,
        persistent: false,
      }) as unknown as WatcherAdapter)
    : defaultWatcherFactory(roots, opts.usePolling === true);

  const ready = new Promise<void>((resolve) => {
    watcher.once("ready", () => resolve());
  });
  watcher.on("all", schedule);
  // A change made while the OS was still attaching raises no event.
  const catchUp = setTimeout(schedule, ATTACH_GRACE_MS);
  if (typeof catchUp.unref === "function") catchUp.unref();
  // Watcher errors are non-fatal by construction: watching is a dev-time
  // convenience layered over the manual reload path, never a hard dependency.
  watcher.on("error", () => undefined);

  return {
    ready,
    close: async () => {
      closed = true;
      clearTimeout(catchUp);
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await Promise.resolve(watcher.close()).catch(() => undefined);
    },
  };
}

// Development-time plugin watch binding: when the session opts in via
// `pluginWatch`, file changes under the plugin roots trigger a session
// reload — the same pipeline a manual `/reload` runs, so discovery, the
// consent gate, and the busy-refusal all keep their production semantics.
// The watcher adds detection, never a new load path: an edit that drifts a
// plugin's content hash drops its executable surfaces until re-approval,
// exactly as if the user had reloaded by hand.
//
// Busy-turn handling: a reload cannot land mid-turn (the tool surface swap
// would corrupt the in-flight provider schema), so the trigger waits for
// idle first. Triggers arriving while one reload is still in flight coalesce
// into a single follow-up — a save burst produces one reload, not a queue.
//
// The reload/idle-wait are injected rather than imported: this leaf must stay
// out of the sessionReload ↔ assembly import graph, and the injection makes
// the trigger logic testable without a session.

import { join } from "node:path";
import { homedir } from "node:os";
import { startPluginWatcher } from "@codepilot/plugins/watch.js";
import type { LifecycleHost } from "./sessionLifecycleTypes.js";

export interface PluginWatchDeps {
  reload: () => Promise<unknown>;
  waitUntilIdle: () => Promise<void>;
  /** Test seam: replaces the watcher factory so trigger logic can be
   * exercised without chokidar or the filesystem. */
  watcherFactory?: Parameters<typeof startPluginWatcher>[0]["watcherFactory"] | undefined;
}

/** Start the plugin watcher for one session. Idempotent: a second call is a
 * no-op so re-arming paths never stack watchers. No-op unless the session's
 * config opts in. Best-effort: a construction failure never aborts the
 * caller — watching is a dev-time convenience, not a session dependency. */
export function bindPluginWatch(host: LifecycleHost, deps: PluginWatchDeps): void {
  if (host.pluginState.watcher()) return;
  const config = host.config as {
    pluginWatch?: boolean | undefined;
    pluginWatchPolling?: boolean | undefined;
  };
  if (config.pluginWatch !== true) return;

  let reloadInFlight = false;
  let queuedWhileInFlight = false;

  const fire = (): void => {
    if (host.disposed) return;
    if (reloadInFlight) {
      queuedWhileInFlight = true;
      return;
    }
    reloadInFlight = true;
    void (async () => {
      try {
        if (host.turns.isBusy()) {
          await deps.waitUntilIdle();
        }
        if (host.disposed) return;
        await deps.reload();
      } catch (err) {
        // A failed or refused reload must never kill the watcher — the next
        // file change re-triggers from scratch. Busy-refusal after the idle
        // wait is a lost race with a freshly started turn; it self-corrects
        // on the developer's next save.
        process.stderr.write(`[plugin-watch] reload failed: ${err instanceof Error ? err.message : String(err)}\n`);
      } finally {
        reloadInFlight = false;
        if (queuedWhileInFlight) {
          queuedWhileInFlight = false;
          fire();
        }
      }
    })();
  };

  try {
    host.pluginState.setWatcher(
      startPluginWatcher({
        roots: [join(homedir(), ".codepilot", "plugins"), join(host.cwd, ".codepilot", "plugins")],
        usePolling: config.pluginWatchPolling === true,
        ...(deps.watcherFactory ? { watcherFactory: deps.watcherFactory } : {}),
        onChange: (changed) => {
          process.stderr.write(`[plugin-watch] change detected: ${changed.join(", ")}\n`);
          fire();
        },
      }),
    );
  } catch {
    /* see the doc-comment — construction is best-effort */
  }
}

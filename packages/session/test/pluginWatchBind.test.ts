// Plugin watch binding trigger logic: the watcher factory is faked so the
// test drives file events directly, while the fingerprinted plugin trees are
// real — the fingerprint gate between event and callback stays exercised.
// What is proven here is the orchestration around the reload: idle waiting,
// in-flight coalescing, disposal, and failure survival.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { bindPluginWatch } from "../src/pluginWatchBind.js";
import type { LifecycleHost } from "../src/sessionLifecycleTypes.js";
import { PluginState } from "../src/pluginState.js";

class FakeWatcher extends EventEmitter {
  async close(): Promise<void> {
    this.removeAllListeners();
  }
}

function makeHost(
  cwd: string,
  opts: { busy?: boolean; pluginWatch?: boolean } = {},
): {
  host: LifecycleHost;
  setBusy(b: boolean): void;
} {
  let busy = opts.busy === true;
  const host = {
    disposed: false,
    cwd,
    config: opts.pluginWatch === false ? {} : { pluginWatch: true },
    pluginState: new PluginState(),
    turns: { isBusy: () => busy },
    setDisposed(value: boolean) {
      host.disposed = value;
    },
  } as unknown as LifecycleHost;
  return {
    host,
    setBusy: (b) => {
      busy = b;
    },
  };
}

describe("bindPluginWatch", () => {
  let work: string;
  let userPlugins: string;
  const watchers: FakeWatcher[] = [];

  const factory = (): FakeWatcher => {
    const w = new FakeWatcher();
    watchers.push(w);
    // chokidar reports readiness asynchronously; mirror that so the bind
    // never depends on synchronous event delivery.
    setTimeout(() => w.emit("ready"), 0);
    return w;
  };

  function plantPlugin(name: string): string {
    const dir = join(userPlugins, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name }), "utf-8");
    return dir;
  }

  /** Push a real byte change through the fake watcher's event channel. */
  function emitChange(w: FakeWatcher, pluginDir: string, n: number): void {
    writeFileSync(join(pluginDir, `f${n}.mjs`), `export default ${n}\n`, "utf-8");
    w.emit("all", "add", join(pluginDir, `f${n}.mjs`));
  }

  async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "cpwatchbind-"));
    userPlugins = join(homedir(), ".codepilot", "plugins");
    rmSync(join(userPlugins, "wplug"), { recursive: true, force: true });
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
    rmSync(join(userPlugins, "wplug"), { recursive: true, force: true });
    watchers.splice(0);
  });

  it("does not construct a watcher unless the config opts in", () => {
    const { host } = makeHost(work, { pluginWatch: false });
    bindPluginWatch(host, {
      reload: async () => undefined,
      waitUntilIdle: async () => undefined,
      watcherFactory: factory as never,
    });
    expect(host.pluginState.watcher()).toBeNull();
    expect(watchers.length).toBe(0);
  });

  it("an idle trigger reloads", async () => {
    const pluginDir = plantPlugin("wplug");
    const { host } = makeHost(work);
    let reloads = 0;
    bindPluginWatch(host, {
      reload: async () => {
        reloads++;
      },
      waitUntilIdle: async () => undefined,
      watcherFactory: factory as never,
    });
    expect(host.pluginState.watcher()).not.toBeNull();
    // The debounce is the production default — wait it out.
    emitChange(watchers[0], pluginDir, 1);
    await waitFor(() => reloads === 1, 3000);
  });

  it("a busy trigger waits for idle before reloading", async () => {
    const pluginDir = plantPlugin("wplug");
    const { host } = makeHost(work, { busy: true });
    const order: string[] = [];
    bindPluginWatch(host, {
      reload: async () => {
        order.push("reload");
      },
      waitUntilIdle: async () => {
        order.push("wait");
        await new Promise((r) => setTimeout(r, 50));
      },
      watcherFactory: factory as never,
    });
    emitChange(watchers[0], pluginDir, 1);
    await waitFor(() => order.includes("reload"), 3000);
    expect(order).toEqual(["wait", "reload"]);
  });

  it("triggers arriving during an in-flight reload coalesce into one follow-up", async () => {
    const pluginDir = plantPlugin("wplug");
    const { host } = makeHost(work);
    let reloads = 0;
    let releaseFirst: (() => void) | undefined;
    let first = true;
    bindPluginWatch(host, {
      reload: async () => {
        reloads++;
        if (first) {
          first = false;
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
      },
      waitUntilIdle: async () => undefined,
      watcherFactory: factory as never,
    });
    emitChange(watchers[0], pluginDir, 1);
    await waitFor(() => reloads === 1, 3000);
    // Two more changes while the first reload is parked mid-flight.
    emitChange(watchers[0], pluginDir, 2);
    emitChange(watchers[0], pluginDir, 3);
    await new Promise((r) => setTimeout(r, 450)); // let the debounce fire
    releaseFirst!();
    await waitFor(() => reloads === 2, 3000);
    await new Promise((r) => setTimeout(r, 200));
    expect(reloads).toBe(2);
  });

  it("a failing reload does not kill the watcher — the next change retries", async () => {
    const pluginDir = plantPlugin("wplug");
    const { host } = makeHost(work);
    let attempts = 0;
    bindPluginWatch(host, {
      reload: async () => {
        attempts++;
        if (attempts === 1) throw new Error("boom");
      },
      waitUntilIdle: async () => undefined,
      watcherFactory: factory as never,
    });
    emitChange(watchers[0], pluginDir, 1);
    await waitFor(() => attempts === 1, 3000);
    emitChange(watchers[0], pluginDir, 2);
    await waitFor(() => attempts === 2, 3000);
  });

  it("a session disposed while waiting for idle never reloads", async () => {
    // The sharper disposal scenario: the trigger was legitimate when it
    // arrived, but the session dies during the idle wait. The check after
    // the wait is the only thing between a zombie session and a reload that
    // reopens its torn-down resources.
    const pluginDir = plantPlugin("wplug");
    const { host } = makeHost(work, { busy: true });
    let reloads = 0;
    let releaseIdle: (() => void) | undefined;
    bindPluginWatch(host, {
      reload: async () => {
        reloads++;
      },
      waitUntilIdle: async () => {
        await new Promise<void>((r) => {
          releaseIdle = r;
        });
      },
      watcherFactory: factory as never,
    });
    emitChange(watchers[0], pluginDir, 1);
    await new Promise((r) => setTimeout(r, 450)); // debounce → fire → parked in the idle wait
    host.setDisposed(true);
    releaseIdle!();
    await new Promise((r) => setTimeout(r, 150));
    expect(reloads).toBe(0);
  });

  it("disposal stops reloads even when events still arrive", async () => {
    const pluginDir = plantPlugin("wplug");
    const { host } = makeHost(work);
    let reloads = 0;
    bindPluginWatch(host, {
      reload: async () => {
        reloads++;
      },
      waitUntilIdle: async () => undefined,
      watcherFactory: factory as never,
    });
    host.setDisposed(true);
    emitChange(watchers[0], pluginDir, 1);
    await new Promise((r) => setTimeout(r, 450));
    expect(reloads).toBe(0);
  });
});

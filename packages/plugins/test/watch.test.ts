// Plugin watcher primitive: real chokidar against real temp trees. The
// fingerprint gate is the behavior under test — only trust-relevant byte
// drift may fire the callback; mtime noise, root-level bookkeeping files,
// and save-burst event storms must not.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPluginWatcher, type PluginWatchHandle } from "../src/watch.js";

function makeTree(): { root: string; pluginDir: string } {
  const root = mkdtempSync(join(tmpdir(), "cpwatch-"));
  const pluginDir = join(root, "demo");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "demo" }), "utf-8");
  writeFileSync(join(pluginDir, "runtime.mjs"), "export default {}\n", "utf-8");
  return { root, pluginDir };
}

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("startPluginWatcher", () => {
  const handles: PluginWatchHandle[] = [];
  const dirs: string[] = [];

  function watch(opts: Parameters<typeof startPluginWatcher>[0]): PluginWatchHandle {
    const h = startPluginWatcher(opts);
    handles.push(h);
    return h;
  }

  afterEach(async () => {
    for (const h of handles.splice(0)) await h.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("fires with the plugin name when a file inside its tree changes", async () => {
    const { root, pluginDir } = makeTree();
    dirs.push(root);
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      debounceMs: 40,
      onChange: (names) => events.push(names),
    });
    await h.ready;
    writeFileSync(join(pluginDir, "runtime.mjs"), "export default { changed: true }\n", "utf-8");
    await waitFor(() => events.length > 0);
    expect(events[0]).toEqual(["demo"]);
  });

  it("reports a change whose event the OS never delivered", async () => {
    const { root, pluginDir } = makeTree();
    dirs.push(root);
    const silent = {
      once: (_: string, cb: () => void) => cb(),
      on: () => undefined,
      close: () => undefined,
    };
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      debounceMs: 40,
      onChange: (names) => events.push(names),
      watcherFactory: (() => silent) as never,
    });
    await h.ready;
    writeFileSync(join(pluginDir, "runtime.mjs"), "export default { changed: true }\n", "utf-8");
    await waitFor(() => events.length > 0);
    expect(events).toEqual([["demo"]]);
  });

  it("does not fire when rewritten bytes are identical — mtime noise is not change", async () => {
    const { root, pluginDir } = makeTree();
    dirs.push(root);
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      debounceMs: 40,
      onChange: (names) => events.push(names),
    });
    await h.ready;
    writeFileSync(join(pluginDir, "runtime.mjs"), "export default {}\n", "utf-8");
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toEqual([]);
  });

  it("does not fire for root-level bookkeeping files like .trust.json", async () => {
    const { root } = makeTree();
    dirs.push(root);
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      debounceMs: 40,
      onChange: (names) => events.push(names),
    });
    await h.ready;
    writeFileSync(join(root, ".trust.json"), JSON.stringify({ plugins: {} }), "utf-8");
    await new Promise((r) => setTimeout(r, 300));
    expect(events).toEqual([]);
  });

  it("coalesces a save burst into a single callback", async () => {
    const { root, pluginDir } = makeTree();
    dirs.push(root);
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      // Generous quiet window so slow CI filesystem-event delivery still lands
      // inside one debounce period.
      debounceMs: 250,
      onChange: (names) => events.push(names),
    });
    await h.ready;
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(pluginDir, "runtime.mjs"), `export default { n: ${i} }\n`, "utf-8");
      await new Promise((r) => setTimeout(r, 10));
    }
    await waitFor(() => events.length > 0);
    await new Promise((r) => setTimeout(r, 500));
    expect(events.length).toBe(1);
  });

  it("detects a plugin appearing after the watcher started", async () => {
    const { root } = makeTree();
    dirs.push(root);
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      debounceMs: 40,
      onChange: (names) => events.push(names),
    });
    await h.ready;
    const late = join(root, "late");
    mkdirSync(late, { recursive: true });
    writeFileSync(join(late, "plugin.json"), JSON.stringify({ name: "late" }), "utf-8");
    await waitFor(() => events.length > 0);
    expect(events[0]).toEqual(["late"]);
  });

  it("detects plugin removal", async () => {
    const { root, pluginDir } = makeTree();
    dirs.push(root);
    const events: string[][] = [];
    const h = watch({
      roots: [root],
      debounceMs: 40,
      onChange: (names) => events.push(names),
    });
    await h.ready;
    rmSync(pluginDir, { recursive: true, force: true });
    await waitFor(() => events.length > 0);
    expect(events[0]).toEqual(["demo"]);
  });

  it("a missing root is skipped without error", async () => {
    const events: string[][] = [];
    const h = watch({
      roots: [join(tmpdir(), "cpwatch-definitely-absent")],
      debounceMs: 40,
      onChange: (names) => events.push(names),
    });
    await h.close();
    expect(events).toEqual([]);
  });
});

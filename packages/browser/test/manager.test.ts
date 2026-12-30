import { describe, expect, test } from "vitest";
import { BrowserSessionManager } from "../src/manager.js";
import type { BrowserActionResult, BrowserBackend, BrowserCapabilities, BrowserImage, BrowserSnapshot, BrowserTabState } from "../src/types.js";

/** In-memory backend double: navigation bumps the generation the way a real
 * renderer does, letting the manager's ref/generation semantics be tested
 * without a browser process. */
class FakeBackend implements BrowserBackend {
  kind = "playwright" as const;
  closed = false;
  private gens = new Map<string, number>();
  private counter = 0;

  capabilities(): BrowserCapabilities {
    return {
      network: false,
      console: false,
      upload: false,
      download: false,
      multiFrame: false,
      trace: false,
    };
  }

  async openTab(input: { url?: string }): Promise<BrowserTabState> {
    this.counter += 1;
    const tabId = `tab_fake${this.counter}`;
    this.gens.set(tabId, 1);
    return { tabId, url: input.url ?? "about:blank", title: "", generation: 1 };
  }

  async closeTab(tabId: string): Promise<void> {
    this.gens.delete(tabId);
  }

  async navigate(tabId: string, url: string): Promise<BrowserTabState> {
    const generation = (this.gens.get(tabId) ?? 0) + 1;
    this.gens.set(tabId, generation);
    return { tabId, url, title: "", generation };
  }

  async snapshot(tabId: string, _opts: { maxNodes: number }): Promise<BrowserSnapshot> {
    return { tabId, generation: this.gens.get(tabId) ?? 1, nodes: [] };
  }

  async screenshot(_tabId: string): Promise<BrowserImage> {
    return { bytes: new Uint8Array(4), width: 1, height: 1 };
  }

  private result(tabId: string): BrowserActionResult {
    return {
      tabId,
      generation: this.gens.get(tabId) ?? 1,
      url: "http://fixture/",
    };
  }

  async click(tabId: string): Promise<BrowserActionResult> {
    return this.result(tabId);
  }
  async fill(tabId: string): Promise<BrowserActionResult> {
    return this.result(tabId);
  }
  async press(tabId: string): Promise<BrowserActionResult> {
    return this.result(tabId);
  }
  async scroll(tabId: string): Promise<BrowserActionResult> {
    return this.result(tabId);
  }
  async evaluate(): Promise<unknown> {
    return null;
  }

  async traceStart(): Promise<void> {
    throw new Error("trace unsupported in this fake");
  }
  async traceStop(): Promise<Uint8Array> {
    throw new Error("trace unsupported in this fake");
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

function makeManager(backend: FakeBackend) {
  return new BrowserSessionManager({ backendFactory: () => backend });
}

describe("BrowserSessionManager", () => {
  test("opens a tab and reports its state", async () => {
    const manager = makeManager(new FakeBackend());
    const tab = await manager.openTab({ url: "http://fixture/" });
    expect(tab.tabId).toMatch(/^tab_/);
    expect(tab.generation).toBe(1);
    await manager.close();
  });

  test("snapshot allocates refs resolvable for a following action", async () => {
    const manager = makeManager(new FakeBackend());
    const tab = await manager.openTab({});
    await manager.noteSnapshotRefs(tab.tabId, tab.generation, [{ role: "button", name: "sign in", tag: "button", backendKey: "k1" }]);
    const result = await manager.click(tab.tabId, "e1");
    expect(result).toMatchObject({ tabId: tab.tabId });
    await manager.close();
  });

  test("rejects a ref after navigation bumped the generation", async () => {
    const manager = makeManager(new FakeBackend());
    const tab = await manager.openTab({});
    await manager.noteSnapshotRefs(tab.tabId, tab.generation, [{ role: "button", name: "sign in", tag: "button", backendKey: "k1" }]);
    await manager.navigate(tab.tabId, "http://fixture/next");
    await expect(manager.click(tab.tabId, "e1")).rejects.toMatchObject({
      code: "stale_ref",
    });
    await manager.close();
  });

  test("rejects an unknown ref with no_such_ref", async () => {
    const manager = makeManager(new FakeBackend());
    const tab = await manager.openTab({});
    await expect(manager.click(tab.tabId, "e42")).rejects.toMatchObject({
      code: "no_such_ref",
    });
    await manager.close();
  });

  test("close shuts the backend down exactly once", async () => {
    const backend = new FakeBackend();
    const manager = makeManager(backend);
    await manager.openTab({});
    await manager.close();
    await manager.close();
    expect(backend.closed).toBe(true);
  });

  test("actions on an unknown tab fail rather than reaching the backend", async () => {
    const manager = makeManager(new FakeBackend());
    await expect(manager.click("tab_missing", "e1")).rejects.toMatchObject({
      code: "no_such_tab",
    });
    await manager.close();
  });

  test("re-acquires a fresh backend after the desktop host detaches", async () => {
    let factories = 0;
    let detached = false;
    const backendFactory = async (): Promise<BrowserBackend> => {
      factories += 1;
      const backend = new FakeBackend();
      backend.isDetached = () => detached;
      return backend;
    };
    const manager = new BrowserSessionManager({ backendFactory });
    const first = await manager.openTab({ url: "http://fixture/one" });
    expect(factories).toBe(1);
    detached = true;
    await expect(manager.snapshot(first.tabId, { maxNodes: 10 })).rejects.toMatchObject({ code: "no_such_tab" });
    detached = false;
    const second = await manager.openTab({ url: "http://fixture/two" });
    expect(factories).toBe(2);
    expect(second.url).toBe("http://fixture/two");
    expect((await manager.snapshot(second.tabId, { maxNodes: 10 })).tabId).toBe(second.tabId);
    await manager.close();
  });
});

import { describe, expect, test } from "vitest";
import { createBrowserTools } from "../src/tools.js";
import { BrowserSessionManager } from "../src/manager.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import type { BrowserActionResult, BrowserBackend, BrowserCapabilities, BrowserImage, BrowserSnapshot, BrowserTabState } from "../src/types.js";

class FakeBackend implements BrowserBackend {
  kind = "playwright" as const;
  private gens = new Map<string, number>();
  private counter = 0;
  capabilities(): BrowserCapabilities {
    return {
      network: false,
      console: false,
      upload: false,
      download: false,
      multiFrame: false,
      trace: true,
    };
  }
  async openTab(input: { url?: string }): Promise<BrowserTabState> {
    this.counter += 1;
    const tabId = `tab_fake${this.counter}`;
    this.gens.set(tabId, 1);
    return {
      tabId,
      url: input.url ?? "about:blank",
      title: "fixture",
      generation: 1,
    };
  }
  async closeTab(): Promise<void> {}
  async navigate(tabId: string, url: string): Promise<BrowserTabState> {
    const generation = (this.gens.get(tabId) ?? 0) + 1;
    this.gens.set(tabId, generation);
    return { tabId, url, title: "fixture", generation };
  }
  async snapshot(tabId: string): Promise<BrowserSnapshot> {
    return {
      tabId,
      generation: this.gens.get(tabId) ?? 1,
      nodes: [
        {
          role: "textbox",
          name: "user",
          tag: "input",
          backendKey: "k1",
          depth: 0,
        },
        {
          role: "button",
          name: "sign in",
          tag: "button",
          backendKey: "k2",
          depth: 0,
        },
      ],
    };
  }
  async screenshot(): Promise<BrowserImage> {
    return {
      bytes: new Uint8Array([0x89, 0x50, 1, 2, 3, 4, 5, 6, 7, 8]),
      width: 800,
      height: 600,
    };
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
  async evaluate(_tabId: string, source: string): Promise<unknown> {
    if (source.includes("querySelector") || source.includes("innerText") || source.includes("location.href")) {
      return true;
    }
    if (source.includes("getEntriesByType")) {
      return {
        navigation: { type: "navigate", loadMs: 120 },
        paint: [{ name: "first-paint", startTimeMs: 80 }],
        resources: { count: 2 },
        memory: null,
      };
    }
    return 42;
  }
  async networkEntries() {
    return [
      {
        method: "GET",
        url: "http://x/api/data?token=•",
        resourceType: "fetch",
        status: 200,
        ts: 1,
      },
      {
        method: "POST",
        url: "http://x/api/save",
        resourceType: "fetch",
        failure: "net::ERR_ABORTED",
        ts: 2,
      },
    ];
  }
  async upload(tabId: string) {
    return { tabId, generation: 1, url: "http://x/" };
  }

  async downloadEntries() {
    return [];
  }

  tracing = false;
  traceStarts = 0;
  async traceStart() {
    if (this.tracing) throw new Error("already tracing");
    this.tracing = true;
    this.traceStarts += 1;
  }
  async traceStop() {
    if (!this.tracing) throw new Error("not tracing");
    this.tracing = false;
    // PK zip magic + payload — tests validate plumbing, not compression.
    return new Uint8Array([0x50, 0x4b, 3, 4, 1, 2, 3, 4]);
  }

  async consoleEntries() {
    return [
      {
        kind: "console" as const,
        level: "log",
        text: "fake-console-line",
        ts: 1,
      },
      {
        kind: "pageerror" as const,
        level: "error",
        text: "fake-page-error",
        ts: 2,
      },
    ];
  }
  async close(): Promise<void> {}
}

function makeTools() {
  const manager = new BrowserSessionManager({
    backendFactory: () => new FakeBackend(),
  });
  return { manager, tools: createBrowserTools({ manager }) };
}

function makeCtx(config?: unknown): ToolContext {
  return {
    cwd: "/tmp",
    artifact: async () => "artifact://test",
    readArtifact: async () => "",
    config: config as ToolContext["config"],
  } as ToolContext;
}

const enabledConfig = { browser: { enabled: true } };

function toolNamed(tools: ReturnType<typeof createBrowserTools>, name: string) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

describe("browser tools", () => {
  test("exposes the MVP tool surface with deferred exposure and unsafe concurrency", () => {
    const { tools } = makeTools();
    const names = tools.map((t) => t.name).sort();
    for (const required of [
      "browser_open",
      "browser_navigate",
      "browser_snapshot",
      "browser_click",
      "browser_fill",
      "browser_press",
      "browser_scroll",
      "browser_screenshot",
      "browser_evaluate",
      "browser_close_tab",
    ]) {
      expect(names).toContain(required);
    }
    for (const tool of tools) {
      expect(tool.exposure).toBe("deferred");
      expect(tool.mayOverlap?.({} as never)).toBe(false);
    }
  });

  test("browser_open refuses when the feature is not enabled", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const result = await open.execute({ url: "http://1.1.1.1/" }, makeCtx({}));
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/disabled|not enabled/i);
  });

  test("browser_open opens a tab and reports its state", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const result = await open.execute({ url: "http://1.1.1.1/" }, makeCtx(enabledConfig));
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("tab_fake1");
  });

  test("browser_snapshot carries the untrusted-content banner and refs", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig);
    const open = toolNamed(tools, "browser_open");
    await open.execute({ url: "http://1.1.1.1/" }, ctx);
    const snapshot = toolNamed(tools, "browser_snapshot");
    const result = await snapshot.execute({ tab: "tab_fake1" }, ctx);
    expect(result.content).toContain("[EXTERNAL WEB CONTENT");
    expect(result.content).toContain('textbox "user" [e1]');
    expect(result.content).toContain('button "sign in" [e2]');
  });

  test("browser_click on a stale ref surfaces recovery language", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig);
    const open = toolNamed(tools, "browser_open");
    await open.execute({ url: "http://1.1.1.1/" }, ctx);
    const snapshot = toolNamed(tools, "browser_snapshot");
    await snapshot.execute({ tab: "tab_fake1" }, ctx);
    const navigate = toolNamed(tools, "browser_navigate");
    await navigate.execute({ tab: "tab_fake1", url: "http://1.1.1.1/next" }, ctx);
    const click = toolNamed(tools, "browser_click");
    const result = await click.execute({ tab: "tab_fake1", ref: "e1" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/fresh snapshot/i);
  });

  test("browser_click on a valid ref succeeds", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig);
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    await toolNamed(tools, "browser_snapshot").execute({ tab: "tab_fake1" }, ctx);
    const result = await toolNamed(tools, "browser_click").execute({ tab: "tab_fake1", ref: "e2" }, ctx);
    expect(result.isError).toBeUndefined();
  });

  test("browser_evaluate refuses when config denies it", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx({ browser: { enabled: true, evaluate: "deny" } });
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    const result = await toolNamed(tools, "browser_evaluate").execute({ tab: "tab_fake1", source: "1+1" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/denied|disabled|refused/i);
  });

  test("browser_evaluate checkPermissions follows the evaluate posture", () => {
    const permissive = createBrowserTools({
      manager: new BrowserSessionManager({
        backendFactory: () => new FakeBackend(),
      }),
    });
    expect(
      toolNamed(permissive, "browser_evaluate").checkPermissions?.({
        tab: "t",
        source: "1+1",
      }),
    ).toBeUndefined();

    const asking = createBrowserTools({
      manager: new BrowserSessionManager({
        backendFactory: () => new FakeBackend(),
      }),
      getConfig: () => ({ evaluate: "ask" }),
    });
    expect(
      toolNamed(asking, "browser_evaluate").checkPermissions?.({
        tab: "t",
        source: "1+1",
      }),
    ).toMatchObject({
      decision: "ask",
      severity: "hard",
    });

    const denying = createBrowserTools({
      manager: new BrowserSessionManager({
        backendFactory: () => new FakeBackend(),
      }),
      getConfig: () => ({ evaluate: "deny" }),
    });
    expect(
      toolNamed(denying, "browser_evaluate").checkPermissions?.({
        tab: "t",
        source: "1+1",
      }),
    ).toMatchObject({
      decision: "deny",
    });
  });

  test("browser_evaluate returns the result when allowed", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig);
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    const result = await toolNamed(tools, "browser_evaluate").execute({ tab: "tab_fake1", source: "1+1" }, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.content).toContain("42");
  });

  test("browser_open and browser_navigate refuse private and metadata destinations", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig);
    for (const url of ["http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://10.0.0.8/"]) {
      const opened = await toolNamed(tools, "browser_open").execute({ url }, ctx);
      expect(opened.isError, url).toBe(true);
      expect(opened.content, url).toMatch(/refused|private|local/i);
    }
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    const nav = await toolNamed(tools, "browser_navigate").execute({ tab: "tab_fake1", url: "http://169.254.169.254/" }, ctx);
    expect(nav.isError).toBe(true);
    expect(nav.content).toMatch(/refused|private/i);
  });

  test("browser_navigate refuses a blocked domain", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx({
      browser: { enabled: true, blockedDomains: ["evil.example"] },
    });
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    const result = await toolNamed(tools, "browser_navigate").execute({ tab: "tab_fake1", url: "http://evil.example/x" }, ctx);
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/blocked/i);
  });

  test("browser_screenshot returns a vision image block", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig);
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    const result = await toolNamed(tools, "browser_screenshot").execute({ tab: "tab_fake1" }, ctx);
    expect(result.isError).toBeUndefined();
    expect(result.images?.[0]?.mediaType).toBe("image/png");
  });
});

describe("browser_snapshot artifact spill", () => {
  test("over-budget snapshots spill the full text to an artifact", async () => {
    class BigBackend extends FakeBackend {
      override async snapshot(tabId: string): Promise<BrowserSnapshot> {
        return {
          tabId,
          generation: 1,
          nodes: Array.from({ length: 300 }, (_, i) => ({
            role: "button",
            name: `button number ${i} with a reasonably long accessible name here`,
            tag: "button",
            backendKey: `k${i}`,
            depth: 0,
          })),
        };
      }
    }
    const manager = new BrowserSessionManager({
      backendFactory: () => new BigBackend(),
    });
    const tools = createBrowserTools({ manager });
    const artifacts: string[] = [];
    const ctx = {
      cwd: "/tmp",
      artifact: async (blob: unknown) => {
        artifacts.push(String(blob));
        return "artifact://snap-1";
      },
      readArtifact: async () => "",
      config: { browser: { enabled: true } },
    } as unknown as ToolContext;
    await toolNamed(tools, "browser_open").execute({ url: "http://1.1.1.1/" }, ctx);
    const result = await toolNamed(tools, "browser_snapshot").execute({ tab: "tab_fake1", max_chars: 2000 }, ctx);
    expect(result.content).toContain("artifact://snap-1");
    expect(result.content).toMatch(/elided|omitted|truncated/i);
    expect(artifacts.length).toBe(1);
    expect(result.content).toContain("button number 0");
    // the artifact carries the FULL capture — including nodes the inline view elided
    expect(artifacts[0]).toContain("button number 299");
    expect(artifacts[0]!.length).toBeGreaterThan(2000);
  });
});

describe("browser_console", () => {
  test("reads captured console entries with the untrusted banner", async () => {
    const { manager, tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    void manager;
    const result = (await toolNamed(tools, "browser_console").execute({ tab: tabId }, makeCtx(enabledConfig) as never)) as { content: string };
    expect(result.content).toContain("EXTERNAL WEB CONTENT");
    expect(result.content).toContain("fake-console-line");
  });

  test("respects the enabled gate", async () => {
    const { tools } = makeTools();
    const result = (await toolNamed(tools, "browser_console").execute({ tab: "tab_fake1" }, makeCtx({ browser: { enabled: false } }) as never)) as {
      content: string;
      isError?: boolean;
    };
    expect(result.isError).toBe(true);
  });
});

describe("browser_network", () => {
  test("reads request summaries with statuses and failures", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    const result = (await toolNamed(tools, "browser_network").execute({ tab: tabId }, makeCtx(enabledConfig) as never)) as { content: string };
    expect(result.content).toContain("EXTERNAL WEB CONTENT");
    expect(result.content).toContain("GET 200");
    expect(result.content).toContain("FAILED(net::ERR_ABORTED)");
    expect(result.content).not.toContain("secret");
  });

  test("substring filter narrows the entries", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    const result = (await toolNamed(tools, "browser_network").execute({ tab: tabId, filter: "/save" }, makeCtx(enabledConfig) as never)) as { content: string };
    expect(result.content).toContain("/save");
    expect(result.content).not.toContain("/data");
  });
});

describe("browser_wait", () => {
  test("reports a met condition", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    const result = (await toolNamed(tools, "browser_wait").execute({ tab: tabId, selector: "#ready", timeout_ms: 200 }, makeCtx(enabledConfig) as never)) as {
      content: string;
    };
    expect(result.content).toContain("met");
  });
});

describe("browser_upload / browser_downloads", () => {
  test("upload is never pre-approvable — hard-ask carries the exact paths", () => {
    const { tools } = makeTools();
    const upload = toolNamed(tools, "browser_upload");
    const refinement = upload.checkPermissions?.({
      tab: "tab_fake1",
      ref: "e1",
      paths: ["/tmp/secret.txt"],
    });
    expect(refinement).toMatchObject({
      decision: "ask",
      severity: "hard",
      ruleSettleable: false,
    });
    expect(refinement && "reason" in refinement ? refinement.reason : "").toContain("/tmp/secret.txt");
  });

  test("upload executes through the manager and reports the new state", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    await toolNamed(tools, "browser_snapshot").execute({ tab: tabId }, makeCtx(enabledConfig) as never);
    const result = (await toolNamed(tools, "browser_upload").execute({ tab: tabId, ref: "e1", paths: ["/tmp/x.txt"] }, makeCtx(enabledConfig) as never)) as {
      content: string;
    };
    expect(result.content).toMatch(/upload ok/i);
  });

  test("downloads listing renders captured entries", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    const result = (await toolNamed(tools, "browser_downloads").execute({ tab: tabId }, makeCtx(enabledConfig) as never)) as { content: string };
    expect(result.content).toMatch(/no downloads|fixture/i);
  });
});

describe("browser_perf", () => {
  test("renders the performance summary with the untrusted banner", async () => {
    const { tools } = makeTools();
    const open = toolNamed(tools, "browser_open");
    const opened = (await open.execute({ url: "http://x/" }, makeCtx(enabledConfig) as never)) as { content: string };
    const tabId = /tab_fake\d+/.exec(opened.content)![0];
    const result = (await toolNamed(tools, "browser_perf").execute({ tab: tabId }, makeCtx(enabledConfig) as never)) as { content: string };
    expect(result.content).toContain("untrusted");
    expect(result.content).toMatch(/navigation|resources/);
  });
});

describe("browser_trace", () => {
  test("start then stop spills the zip to an artifact and reports its size", async () => {
    const { tools } = makeTools();
    const artifacts: unknown[] = [];
    const ctx = {
      ...makeCtx(enabledConfig),
      artifact: async (blob: unknown, name: string) => {
        artifacts.push({ blob, name });
        return "artifact://trace-1";
      },
    } as never;
    const trace = toolNamed(tools, "browser_trace");
    const started = (await trace.execute({ action: "start" }, ctx)) as {
      content: string;
    };
    expect(started.content).toContain("started");
    const stopped = (await trace.execute({ action: "stop" }, ctx)) as {
      content: string;
    };
    expect(stopped.content).toContain("8 bytes");
    expect(stopped.content).toContain("artifact://trace-1");
    expect(artifacts.length).toBe(1);
    expect((artifacts[0] as { name: string }).name).toBe("browser-trace.zip");
  });

  test("double start surfaces the honest error", async () => {
    const { tools } = makeTools();
    const ctx = makeCtx(enabledConfig) as never;
    const trace = toolNamed(tools, "browser_trace");
    await trace.execute({ action: "start" }, ctx);
    const second = (await trace.execute({ action: "start" }, ctx)) as {
      content: string;
    };
    expect(second.content).toMatch(/already/i);
  });
});

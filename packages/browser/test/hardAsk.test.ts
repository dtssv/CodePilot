import { describe, expect, test } from "vitest";
import { createBrowserTools } from "../src/tools.js";
import { BrowserSessionManager } from "../src/manager.js";
import type { BrowserActionResult, BrowserBackend, BrowserCapabilities, BrowserImage, BrowserSnapshot, BrowserTabState, SnapshotNode } from "../src/types.js";

/** Backend double whose snapshot carries realistic sensitive-element shapes:
 * a password input, a submit button, a plain button. */
class SensitiveBackend implements BrowserBackend {
  kind = "playwright" as const;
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
    return {
      tabId: "tab_s1",
      url: input.url ?? "about:blank",
      title: "",
      generation: 1,
    };
  }
  async closeTab(): Promise<void> {}
  async navigate(tabId: string, url: string): Promise<BrowserTabState> {
    return { tabId, url, title: "", generation: 2 };
  }
  async snapshot(tabId: string): Promise<BrowserSnapshot> {
    const nodes: SnapshotNode[] = [
      {
        role: "textbox",
        name: "password",
        tag: "input",
        backendKey: "k1",
        depth: 0,
        inputType: "password",
      },
      {
        role: "button",
        name: "sign in",
        tag: "button",
        backendKey: "k2",
        depth: 0,
        submitsForm: true,
      },
      {
        role: "button",
        name: "cancel",
        tag: "button",
        backendKey: "k3",
        depth: 0,
      },
      {
        role: "textbox",
        name: "card number",
        tag: "input",
        backendKey: "k4",
        depth: 0,
        autocomplete: "cc-number",
      },
    ];
    return { tabId, generation: 1, nodes };
  }
  async screenshot(): Promise<BrowserImage> {
    return { bytes: new Uint8Array(4), width: 1, height: 1 };
  }
  private result(tabId: string): BrowserActionResult {
    return { tabId, generation: 1, url: "http://fixture/" };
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
  async close(): Promise<void> {}
}

async function setup() {
  const manager = new BrowserSessionManager({
    backendFactory: () => new SensitiveBackend(),
  });
  const tools = createBrowserTools({ manager });
  const ctx = { cwd: "/tmp" } as never;
  // materialize the refs exactly the way the real flow does: open + snapshot
  await manager.openTab({ url: "http://fixture/login" });
  await manager.snapshotTab("tab_s1", { maxNodes: 500, maxChars: 20000 });
  return { manager, tools, ctx };
}

function check(tool: { checkPermissions?: (input: unknown, ctx: never) => unknown }, input: unknown) {
  return tool.checkPermissions?.(input, {
    cwd: "/tmp",
    permissionMode: "ask",
  } as never) as
    | {
        decision: string;
        severity?: string;
        ruleSettleable?: boolean;
        reason: string;
      }
    | undefined;
}

describe("browser hard-ask heuristics", () => {
  test("fill into a password input is a hard ask that no rule can settle", async () => {
    const { tools } = await setup();
    const fill = tools.find((t) => t.name === "browser_fill")!;
    const out = check(fill as never, {
      tab: "tab_s1",
      ref: "e1",
      text: "hunter2",
    });
    expect(out?.decision).toBe("ask");
    expect(out?.severity).toBe("hard");
    expect(out?.ruleSettleable).toBe(false);
    expect(out?.reason).toMatch(/password/i);
    expect(out?.reason).toContain("fixture");
  });

  test("clicking a submit button is a hard ask that no rule can settle", async () => {
    const { tools } = await setup();
    const click = tools.find((t) => t.name === "browser_click")!;
    const out = check(click as never, { tab: "tab_s1", ref: "e2" });
    expect(out?.decision).toBe("ask");
    expect(out?.severity).toBe("hard");
    expect(out?.ruleSettleable).toBe(false);
    expect(out?.reason).toMatch(/submit/i);
    expect(out?.reason).toContain("fixture");
  });

  test("clicking an ordinary button carries no extra semantic constraint", async () => {
    const { tools } = await setup();
    const click = tools.find((t) => t.name === "browser_click")!;
    const out = check(click as never, { tab: "tab_s1", ref: "e3" });
    expect(out).toBeUndefined();
  });

  test("fill into a credit-card autocomplete field is a hard non-settleable ask", async () => {
    const { tools } = await setup();
    const fill = tools.find((t) => t.name === "browser_fill")!;
    const out = check(fill as never, {
      tab: "tab_s1",
      ref: "e4",
      text: "4242",
    });
    expect(out?.decision).toBe("ask");
    expect(out?.ruleSettleable).toBe(false);
    expect(out?.reason).toMatch(/payment|card/i);
  });

  test("evaluate carries no constraint by default — the browser policy tier governs it", async () => {
    const { tools } = await setup();
    const evaluate = tools.find((t) => t.name === "browser_evaluate")!;
    expect(check(evaluate as never, { tab: "tab_s1", source: "1+1" })).toBeUndefined();
  });

  test("a stale or unknown ref degrades to no constraint rather than throwing", async () => {
    const { tools } = await setup();
    const click = tools.find((t) => t.name === "browser_click")!;
    expect(() => check(click as never, { tab: "tab_s1", ref: "e99" })).not.toThrow();
    expect(check(click as never, { tab: "tab_s1", ref: "e99" })).toBeUndefined();
    expect(check(click as never, { tab: "tab_missing", ref: "e1" })).toBeUndefined();
    expect(check(click as never, { malformed: true })).toBeUndefined();
  });
});

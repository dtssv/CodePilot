import { describe, expect, test } from "vitest";
import { evaluatePermissionPolicyDetailed } from "@codepilot/permissions/policyDecision.js";
import { BrowserSessionManager } from "@codepilot/browser/manager.js";
import { createBrowserTools } from "@codepilot/browser/tools.js";
import type {
  BrowserActionResult,
  BrowserBackend,
  BrowserCapabilities,
  BrowserImage,
  BrowserSnapshot,
  BrowserTabState,
  SnapshotNode,
} from "@codepilot/browser/types.js";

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
        role: "button",
        name: "place order",
        tag: "button",
        backendKey: "k1",
        depth: 0,
        submitsForm: true,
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

async function materializedTools() {
  const manager = new BrowserSessionManager({
    backendFactory: () => new SensitiveBackend(),
  });
  const tools = createBrowserTools({ manager });
  await manager.openTab({ url: "http://fixture/checkout" });
  await manager.snapshotTab("tab_s1", { maxNodes: 500, maxChars: 20000 });
  return { tools };
}

describe("browser hard-ask through the real permission engine", () => {
  test("an allow rule cannot pre-approve clicking a submit control", async () => {
    const { tools } = await materializedTools();
    const click = tools.find((t) => t.name === "browser_click")!;
    const decision = evaluatePermissionPolicyDetailed({
      tool: click as never,
      input: { tab: "tab_s1", ref: "e1" },
      rules: { allow: ["browser_click"] },
      cwd: "/tmp",
      mode: "ask",
    } as never);
    expect(decision.decision).toBe("ask");
    expect(decision.reason).toMatch(/submit/i);
  });

  test("an allow rule cannot pre-approve browser_evaluate when the posture is ask", async () => {
    const manager = new BrowserSessionManager({
      backendFactory: () => new SensitiveBackend(),
    });
    const tools = createBrowserTools({
      manager,
      getConfig: () => ({ evaluate: "ask" }),
    });
    await manager.openTab({ url: "http://fixture/checkout" });
    await manager.snapshotTab("tab_s1", { maxNodes: 500, maxChars: 20000 });
    const evaluate = tools.find((t) => t.name === "browser_evaluate")!;
    const decision = evaluatePermissionPolicyDetailed({
      tool: evaluate as never,
      input: { tab: "tab_s1", source: "document.cookie" },
      rules: { allow: ["browser_evaluate"] },
      cwd: "/tmp",
      mode: "ask",
    } as never);
    expect(decision.decision).toBe("ask");
  });

  test("clicking a control with no sensitive metadata asks only through the base tier", async () => {
    const { tools } = await materializedTools();
    const click = tools.find((t) => t.name === "browser_click")!;
    // unknown ref → no semantic constraint → the execute tier still asks in ask mode,
    // but an allow rule settles it exactly the way ordinary tools behave
    const decision = evaluatePermissionPolicyDetailed({
      tool: click as never,
      input: { tab: "tab_s1", ref: "e99" },
      rules: { allow: ["browser_click"] },
      cwd: "/tmp",
      mode: "ask",
    } as never);
    expect(decision.decision).toBe("allow");
  });
});

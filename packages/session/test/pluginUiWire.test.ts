// Plugin-UI end to end across the isolation boundary: a real worker process
// pushes declarative frames over IPC, the host mediation validates and
// mirrors them, and interaction events round-trip back into worker code —
// the worker's answer arriving as a new frame, never as a callback crossing
// the boundary.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { loadPluginRuntimes } from "@codepilot/plugins/runtime.js";
import { RuntimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ALWAYS_TRUSTING_GATE } from "@codepilot/plugins/pluginsTrust.js";
import { PluginUiHost, type PluginUiLifecycleEvent } from "@codepilot/plugins/uiHost.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function plantUiPlugin(permissions: string[]): {
  dir: string;
  manifest: Record<string, unknown>;
} {
  const dir = mkdtempSync(join(tmpdir(), "cp-ui-plug-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "runtime"), { recursive: true });
  // The worker-side runtime: renders a panel with one button, and answers
  // interaction events by replacing the tree with content derived from the
  // event — the observable proof that declarative events reached plugin code.
  writeFileSync(
    join(dir, "runtime", "rt.mjs"),
    `export default {
      name: "ui-runtime",
      create: ({ toolkit }) => ({
        name: "ui-runtime",
        state: () => "idle",
        cancel: () => {},
        prompt: async () => {
          const refusal = await toolkit.ui.render({
            v: 1,
            panelId: "dash",
            title: "Dashboard",
            root: {
              type: "card",
              title: "Status",
              children: [
                { type: "text", text: "waiting" },
                { type: "button", key: "go", label: "Go" },
              ],
            },
          }, {
            onEvent: (event) => {
              if (event && event.type === "press" && event.key === "go") {
                void toolkit.ui.update("dash", {
                  type: "card",
                  title: "Status",
                  children: [{ type: "text", text: "pressed-go", tone: "success" }],
                });
              }
            },
          });
          const refusal2 = await toolkit.ui.render({
            v: 1,
            panelId: "controls",
            title: "Controls",
            root: {
              type: "card",
              children: [
                {
                  type: "table",
                  columns: [{ key: "k", label: "Key" }, { key: "v", label: "Value" }],
                  rows: [["alpha", 1], ["beta", 2]],
                },
                {
                  type: "form",
                  key: "settings",
                  submitLabel: "Apply",
                  children: [
                    { type: "input", key: "name", label: "Name", value: "initial" },
                    { type: "select", key: "tier", label: "Tier", options: [
                      { value: "a", label: "A" }, { value: "b", label: "B" },
                    ], value: "a" },
                  ],
                },
              ],
            },
          }, {
            onEvent: (event) => {
              if (event && event.type === "submit" && event.key === "settings") {
                void toolkit.ui.update("controls", {
                  type: "card",
                  children: [{ type: "text", text: "got-" + event.values.name + "-" + event.values.tier }],
                });
              }
            },
          });
          return { events: [], stopReason: "end_turn", renderRefusal: refusal ?? refusal2 };
        },
      }),
    };\n`,
  );
  const manifest: Record<string, unknown> = {
    name: "uiplug",
    version: "0.0.1",
    runtime: { module: "runtime/rt.mjs", name: "ui-runtime", isolated: true },
    permissions,
  };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
  return { dir, manifest };
}

function fakePlugin(dir: string, manifest: Record<string, unknown>) {
  return { manifest, path: dir, source: "user", resourceDirs: {} } as never;
}

function harness(allowsUi: boolean) {
  const emitted: PluginUiLifecycleEvent[] = [];
  const audit: Array<{ kind: string; detail: string }> = [];
  const host = new PluginUiHost({
    allowsUi: () => allowsUi,
    emit: (e) => emitted.push(e),
    audit: (row) => audit.push(row),
  });
  const bridge = {
    render: (plugin: string, frame: unknown, sink: (panelId: string, event: unknown) => void) => host.render(plugin, frame, sink),
    update: (plugin: string, panelId: string, root: unknown) => host.update(plugin, panelId, root),
    unrender: (plugin: string, panelId: string) => host.unrender(plugin, panelId),
    detach: (plugin: string) => host.detach(plugin),
  };
  return { host, emitted, audit, bridge };
}

async function waitFor(cond: () => boolean, ms: number, label: string): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe.skipIf(!isolatedWorkerSandboxAvailable)("isolated plugin UI transport", () => {
  it("frames cross IPC validated, and interaction events round-trip into worker code", async () => {
    const { dir, manifest } = plantUiPlugin(["runtime", "tools", "ui"]);
    const plugins = new Map([["uiplug", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);

    const { host, emitted, bridge } = harness(true);
    const rt = registry.resolve("ui-runtime", {
      cwd: dir,
      pluginUiBridge: bridge,
    } as never);
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
      renderRefusal?: string | null;
    };

    // The render RPC resolved inside the worker's prompt — acceptance means
    // the frame already passed mediation.
    expect(out.renderRefusal).toBeNull();
    const render = emitted.find((e) => e.op === "render");
    expect(render).toBeDefined();
    expect(render!.plugin).toBe("uiplug");
    expect(render!.panelId).toBe("dash");
    expect(host.frames().some((f) => f.panelId === "dash")).toBe(true);
    expect(
      (
        host.frames().find((f) => f.panelId === "dash")!.frame.root as {
          type: string;
        }
      ).type,
    ).toBe("card");

    // Interaction round trip: host mediation → sink → uiEvent op → worker
    // handler → ui.update → new frame. The updated text is worker-computed,
    // proving plugin code ran in answer to the declarative event.
    const refusal = host.deliverEvent("uiplug", "dash", {
      type: "press",
      key: "go",
    });
    expect(refusal).toBeNull();
    await waitFor(() => emitted.some((e) => e.op === "update"), 10_000, "the worker's update frame");
    const updated = host.frames().find((f) => f.panelId === "dash")!.frame.root as { children: Array<{ text?: string }> };
    expect(updated.children[0].text).toBe("pressed-go");

    await (rt as { dispose?: () => void | Promise<void> }).dispose?.();
  }, 40_000);

  it("table and form primitives cross the boundary, and submit carries every value atomically", async () => {
    const { dir, manifest } = plantUiPlugin(["runtime", "tools", "ui"]);
    const plugins = new Map([["uiplug", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);

    const { host, emitted, bridge } = harness(true);
    const rt = registry.resolve("ui-runtime", {
      cwd: dir,
      pluginUiBridge: bridge,
    } as never);
    await rt.prompt({ text: "hi" }, { cwd: dir } as never);

    // Both panels rendered; the controls frame carries the table and the
    // form tree structurally intact across the wire.
    const mirror = host.frames();
    expect(mirror).toHaveLength(2);
    const controls = mirror.find((f) => f.panelId === "controls")!.frame.root as {
      children: Array<{
        type: string;
        rows?: unknown[][];
        children?: Array<{ type: string }>;
      }>;
    };
    const table = controls.children.find((c) => c.type === "table");
    expect(table?.rows).toEqual([
      ["alpha", 1],
      ["beta", 2],
    ]);
    const form = controls.children.find((c) => c.type === "form");
    expect(form).toBeDefined();

    // Atomic submit: one event carries every committed value; the worker's
    // answer proves the values arrived intact.
    const refusal = host.deliverEvent("uiplug", "controls", {
      type: "submit",
      key: "settings",
      values: { name: "edited", tier: "b" },
    });
    expect(refusal).toBeNull();
    await waitFor(() => emitted.some((e) => e.op === "update" && e.panelId === "controls"), 10_000, "the worker's submit-answer frame");
    const answered = host.frames().find((f) => f.panelId === "controls")!.frame.root as {
      children: Array<{ text?: string }>;
    };
    expect(answered.children[0].text).toBe("got-edited-b");

    await (rt as { dispose?: () => void | Promise<void> }).dispose?.();
  }, 40_000);

  it("a worker pushing frames without the ui permission is refused at mediation", async () => {
    const { dir, manifest } = plantUiPlugin(["runtime", "tools"]);
    const plugins = new Map([["uiplug", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    const res = await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);
    expect(res.errors.size).toBe(0);

    // The permission posture here mirrors production: the mediation gate is
    // computed from the manifest's declared permissions — this plugin never
    // declared ui, so the gate denies.
    const { emitted, audit, bridge } = harness(false);
    const rt = registry.resolve("ui-runtime", {
      cwd: dir,
      pluginUiBridge: bridge,
    } as never);
    const out = (await rt.prompt({ text: "hi" }, { cwd: dir } as never)) as {
      renderRefusal?: string | null;
    };

    expect(out.renderRefusal).toContain("without declaring");
    expect(emitted).toHaveLength(0);
    expect(audit.some((row) => row.kind === "capability_denied")).toBe(true);

    await (rt as { dispose?: () => void | Promise<void> }).dispose?.();
  }, 40_000);

  it("worker death detaches the plugin's panels — zombie panels never paint", async () => {
    const { dir, manifest } = plantUiPlugin(["runtime", "tools", "ui"]);
    const plugins = new Map([["uiplug", fakePlugin(dir, manifest)]]);
    const registry = new RuntimeRegistry();
    await loadPluginRuntimes(plugins, registry, ALWAYS_TRUSTING_GATE);

    const { host, emitted, bridge } = harness(true);
    const rt = registry.resolve("ui-runtime", {
      cwd: dir,
      pluginUiBridge: bridge,
    } as never);
    await rt.prompt({ text: "hi" }, { cwd: dir } as never);
    expect(host.frames().length).toBeGreaterThan(0);

    await (rt as { dispose?: () => void | Promise<void> }).dispose?.();
    await waitFor(() => emitted.some((e) => e.op === "unrender"), 10_000, "detach unrender after worker exit");
    expect(host.frames()).toHaveLength(0);
  }, 40_000);
});

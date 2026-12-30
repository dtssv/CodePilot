// Plugin-UI session wiring, end to end: manifest discovery → capability
// snapshot → toolkit facade → session mediation → transient fan-out. Frames
// are rendering facts and must never enter the durable transcript; refusals
// are security facts and must persist as audit rows.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { createSession } from "@codepilot/session/sessionUtils.js";
import type { Event } from "../src/types.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";
import { rmTree } from "./helpers/rmTree.js";

let base: string;

const APPROVE_ALL = { isTrusted: () => true };

function writePlugin(name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  const dir = join(base, ".codepilot", "plugins", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
}

// In-process runtime rendering a panel at create() time and answering press
// events with a worker-computed tree replacement — the same observable round
// trip the isolated transport uses, minus the process boundary.
const UI_MODULE = `
export default {
  name: "ui-session-runtime",
  create({ toolkit }) {
    if (toolkit.ui) {
      void toolkit.ui.render({
        v: 1,
        panelId: "main",
        title: "Session Panel",
        root: {
          type: "card",
          children: [
            { type: "text", text: "before" },
            { type: "button", key: "go", label: "Go" },
          ],
        },
      }, {
        onEvent: (event) => {
          if (event && event.type === "press") {
            void toolkit.ui.update("main", {
              type: "card",
              children: [{ type: "text", text: "after-" + event.key }],
            });
          }
        },
      });
    }
    return {
      name: "ui-session-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "ok" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-ui-sess-"));
});
afterEach(() => {
  rmTree(base);
  runtimeRegistry.unregister("ui-session-runtime");
});

function plant(name: string, permissions: string[]): void {
  writePlugin(
    name,
    {
      name,
      description: "d",
      version: "1.0.0",
      permissions,
      runtime: {
        module: "./runtime.mjs",
        name: "ui-session-runtime",
        default: true,
      },
    },
    { "runtime.mjs": UI_MODULE },
  );
}

describe.skipIf(!isolatedWorkerSandboxAvailable)("session plugin-UI wiring", () => {
  it("frames emit transiently, mirror for late joiners, and never persist", async () => {
    plant("uiplug", ["runtime", "tools", "ui"]);
    const session = await createSession({
      cwd: base,
      model: "mock-large",
      pluginTrust: APPROVE_ALL,
    });

    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));

    // Runtime resolution happens lazily — force it, which runs the plugin's
    // create() and with it the render call.
    expect(session.introspection.getRuntimeName()).toBe("ui-session-runtime");
    const rt = session.introspection.getRuntime() as { ready?: Promise<void> };
    if (rt.ready) await rt.ready;

    const renderEvents = seen.filter((e) => e.type === "plugin_ui");
    expect(renderEvents.length).toBeGreaterThan(0);
    expect(renderEvents[0]).toMatchObject({
      type: "plugin_ui",
      plugin: "uiplug",
      panelId: "main",
      op: "render",
    });

    // The late-joiner mirror carries the same frame.
    const mirror = session.pluginUiFrames();
    expect(mirror).toHaveLength(1);
    expect(mirror[0].plugin).toBe("uiplug");

    // Transient by contract: the frame is a rendering fact — neither the
    // live transcript nor the durable event chain may carry it.
    expect(session.events.filter((e) => e.type === "plugin_ui")).toHaveLength(0);
    expect(session.persisted.filter((e) => e.type === "plugin_ui")).toHaveLength(0);

    // Interaction round trip: press → handler → worker-computed update frame.
    const refusal = session.deliverPluginUiEvent("uiplug", "main", {
      type: "press",
      key: "go",
    });
    expect(refusal).toBeNull();
    let update = seen.find((e) => e.type === "plugin_ui" && e.op === "update");
    for (let i = 0; i < 40 && !update; i++) {
      await new Promise((r) => setTimeout(r, 50));
      update = seen.find((e) => e.type === "plugin_ui" && e.op === "update");
    }
    expect(update).toBeDefined();
    const frame = (update as { frame?: { root?: { children?: Array<{ text?: string }> } } }).frame;
    expect(frame?.root?.children?.[0]?.text).toBe("after-go");

    await session.lifecycle.dispose();
  });

  it("a plugin without the ui permission is refused and the refusal persists as an audit row", async () => {
    plant("uiplug", ["runtime", "tools"]);
    const session = await createSession({
      cwd: base,
      model: "mock-large",
      pluginTrust: APPROVE_ALL,
    });

    const deniedRt = session.introspection.getRuntime() as {
      ready?: Promise<void>;
    };
    if (deniedRt.ready) await deniedRt.ready;

    // No frame anywhere: not live, not mirrored, not persisted.
    expect(session.pluginUiFrames()).toHaveLength(0);
    expect(session.events.filter((e) => e.type === "plugin_ui")).toHaveLength(0);

    const denials = session.events.filter((e) => e.type === "extension_audit" && e.kind === "capability_denied");
    expect(denials.length).toBeGreaterThan(0);
    expect((denials[0] as { detail?: string }).detail).toContain("ui");
    // Audit is a security fact — it must be durable, unlike the frames.
    expect(session.persisted.filter((e) => e.type === "extension_audit" && e.kind === "capability_denied").length).toBeGreaterThan(0);

    await session.lifecycle.dispose();
  });
});

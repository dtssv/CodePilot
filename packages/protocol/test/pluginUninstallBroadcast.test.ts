// Uninstall broadcast: removing a plugin must trigger a live reload in every
// active session so contributions leave memory immediately — the reconcile
// model is the disposer, and the RPC is its trigger.

import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { handlePluginsUninstall } from "../src/server/handlers/plugins.js";
import type { ServerContext } from "../src/server/context.js";

describe("plugins/uninstall broadcast", () => {
  it("triggers reload on every live session after removal", async () => {
    const home = process.env.CODEPILOT_HOME!;
    const dir = join(home, ".codepilot", "plugins", "victim");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.json"), JSON.stringify({ name: "victim", version: "1.0.0", description: "d" }));

    const reloads: string[] = [];
    const mkSession = (id: string, fail = false) => ({
      lifecycle: {
        reload: async () => {
          if (fail) throw new Error("reload boom");
          reloads.push(id);
        },
      },
    });
    const ctx = {
      sessions: new Map([
        ["s1", mkSession("s1")],
        ["s2", mkSession("s2", true)], // a failing reload must not stop others or the RPC
        ["s3", mkSession("s3")],
      ]),
    } as unknown as ServerContext;

    const r = await handlePluginsUninstall(ctx, { name: "victim" });
    expect(r.removed).toBe(true);
    // fire-and-forget: let the microtask queue drain
    await new Promise((res) => setImmediate(res));
    await new Promise((res) => setImmediate(res));
    expect(reloads.sort()).toEqual(["s1", "s3"]);
  });

  it("does not broadcast when nothing was removed", async () => {
    const reloads: string[] = [];
    const ctx = {
      sessions: new Map([
        [
          "s1",
          {
            lifecycle: {
              reload: async () => {
                reloads.push("s1");
              },
            },
          },
        ],
      ]),
    } as unknown as ServerContext;
    const r = await handlePluginsUninstall(ctx, {
      name: "never-existed-plugin",
    });
    expect(r.removed).toBe(false);
    await new Promise((res) => setImmediate(res));
    expect(reloads).toEqual([]);
  });
});

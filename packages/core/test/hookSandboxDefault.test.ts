import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HookEngine } from "@codepilot/hooks/hooks.js";
import { createSession } from "../src/session/session.js";
import { openTrustStore } from "@codepilot/trust/projectTrust.js";

delete process.env.CODEPILOT_PROJECT_TRUST;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = join(tmpdir(), `cp-hooksandbox-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

describe("hookSandbox default", () => {
  it("wire command hooks into the session sandbox when the setting is absent", async () => {
    const proj = tmp();
    const spy = vi.spyOn(HookEngine.prototype, "setCommandSandbox");
    const session = await createSession({ cwd: proj });
    try {
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls[0]?.[0]?.mode).not.toBe("off");
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
    }
  });

  it("hookSandbox:false explicitly leaves command hooks outside the sandbox", async () => {
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ hookSandbox: false }));
    openTrustStore().set(proj, true);
    const spy = vi.spyOn(HookEngine.prototype, "setCommandSandbox");
    const session = await createSession({ cwd: proj });
    try {
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
    }
  });
});

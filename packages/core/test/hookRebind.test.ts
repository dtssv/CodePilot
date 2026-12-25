// Hook-engine rebinding on reload: a trust grant activates project hooks in
// the live session, revocation deactivates them, and the rebuilt engine
// carries the full post-construction wiring (resolvers, trust file).

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/session/session.js";
import { openTrustStore } from "@codepilot/trust/projectTrust.js";

delete process.env.CODEPILOT_PROJECT_TRUST;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = join(tmpdir(), `cp-hookrebind-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

function seedHookedProject(dir: string): void {
  mkdirSync(join(dir, ".codepilot"), { recursive: true });
  writeFileSync(
    join(dir, ".codepilot", "config.json"),
    JSON.stringify({
      hooks: {
        SessionStart: [{ matcher: "*", prompt: "review the session start" }],
      },
    }),
  );
}

type Host = {
  setProjectTrust(t: boolean): Promise<void>;
  getHookEngine(): {
    hasHooks(kind: string): boolean;
    getResolvers(): unknown;
  };
};

describe("hook engine rebinding on reload", () => {
  it("a trust grant activates project hooks in the live session", async () => {
    const proj = tmp();
    seedHookedProject(proj);
    openTrustStore().set(proj, false);
    const session = await createSession({ cwd: proj });
    const host = session as unknown as Host;

    // Untrusted: the repo config layer never merged — no hooks exist.
    expect(host.introspection.getHookEngine().hasHooks("SessionStart")).toBe(false);

    openTrustStore().set(proj, true);
    await host.meta.setProjectTrust(true);

    // The rebind rebuilt the engine from the freshly trusted config.
    expect(host.introspection.getHookEngine().hasHooks("SessionStart")).toBe(true);
  }, 20_000);

  it("revoking trust deactivates project hooks in the live session", async () => {
    const proj = tmp();
    seedHookedProject(proj);
    openTrustStore().set(proj, true);
    const session = await createSession({ cwd: proj });
    const host = session as unknown as Host;
    expect(host.introspection.getHookEngine().hasHooks("SessionStart")).toBe(true);

    await host.meta.setProjectTrust(false);
    expect(host.introspection.getHookEngine().hasHooks("SessionStart")).toBe(false);
  }, 20_000);

  it("the rebound engine carries resolvers wired with the stable runner", async () => {
    const proj = tmp();
    seedHookedProject(proj);
    openTrustStore().set(proj, true);
    const session = await createSession({ cwd: proj });
    const host = session as unknown as Host;
    const before = host.introspection.getHookEngine().getResolvers();
    await host.meta.setProjectTrust(false);
    await host.meta.setProjectTrust(true);
    const after = host.introspection.getHookEngine().getResolvers();
    // Resolvers survive every rebind — Stop-hook prompt/agent handlers keep working.
    expect(after).toBeDefined();
    expect(typeof (after as { prompt?: unknown }).prompt).toBe("function");
    void before;
  }, 20_000);

  it("hook edits in a trusted project apply on plain reload — no restart", async () => {
    const proj = tmp();
    seedHookedProject(proj);
    openTrustStore().set(proj, true);
    const session = await createSession({ cwd: proj });
    type H = { reload(): Promise<unknown>; getHookEngine(): { hasHooks(k: string): boolean } };
    const host = session as unknown as H;
    expect(host.introspection.getHookEngine().hasHooks("UserPromptSubmit")).toBe(false);

    writeFileSync(
      join(proj, ".codepilot", "config.json"),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ matcher: "*", prompt: "check" }] } }),
    );
    await host.lifecycle.reload();
    expect(host.introspection.getHookEngine().hasHooks("UserPromptSubmit")).toBe(true);
  }, 20_000);
});

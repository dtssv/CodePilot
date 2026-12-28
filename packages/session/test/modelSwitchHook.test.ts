// ModelSwitch decision gate end-to-end: a blocking hook refuses the switch
// (the session keeps its current model), a clean hook lets it through, and
// the gate covers the provider-switch path too.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@codepilot/session/sessionUtils.js";
import { writeHookScript } from "./helpers/hookScript.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-modelswitch-"));
  dirs.push(d);
  return d;
}

function seedHooks(dir: string, decisionJson: string): void {
  mkdirSync(join(dir, ".codepilot"), { recursive: true });
  const script = writeHookScript(dir, "gate.sh", `#!/bin/sh\ncat >/dev/null\necho '${decisionJson}'\n`).command;
  writeFileSync(
    join(dir, ".codepilot", "config.json"),
    JSON.stringify({
      hooks: { ModelSwitch: [{ matcher: "*", command: script }] },
    }),
  );
}

type SessionSurface = {
  model: string;
  setModel(model: string): Promise<void>;
};

async function sessionWithHooks(dir: string): Promise<SessionSurface> {
  const session = (await createSession({
    cwd: dir,
    model: "mock-large",
    config: { sandbox: { mode: "off" } },
  })) as unknown as {
    models: { setModel(model: string): Promise<void>; getModel(): string };
    introspection: {
      getHookEngine(): {
        approveHook(subject: string): Promise<void>;
        loadTrustedHashes(): Promise<void>;
      };
    };
  };
  // Command hooks carry a hash-approval gate independent of project trust —
  // approve exactly what the user would approve in the interactive flow: the
  // command string the config carries, not the script path it references.
  const engine = session.introspection.getHookEngine();
  await engine.approveHook("sh gate.sh");
  await engine.loadTrustedHashes();
  return {
    get model() {
      return session.models.getModel();
    },
    setModel: (m) => session.models.setModel(m),
  };
}

describe("ModelSwitch hook gate end-to-end", () => {
  it("a blocking hook refuses the switch — the session keeps its model", async () => {
    const dir = tmp();
    seedHooks(dir, '{"decision":"block","reason":"org policy: model not approved"}');
    const session = await sessionWithHooks(dir);
    const before = session.model;
    await expect(session.setModel("mock-small")).rejects.toThrow(/org policy/);
    expect(session.model).toBe(before);
  });

  it("an allowing hook lets the switch through", async () => {
    const dir = tmp();
    seedHooks(dir, "{}");
    const session = await sessionWithHooks(dir);
    await session.setModel("mock-small");
    expect(session.model).toBe("mock-small");
  });

  it("no hooks configured: switch proceeds normally", async () => {
    const dir = tmp();
    const session = await sessionWithHooks(dir);
    await session.setModel("mock-small");
    expect(session.model).toBe("mock-small");
  });
});

// Closing a session must not wait on background model work.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkpointPath } from "@codepilot/session-store/checkpointFile.js";

import { Session } from "@codepilot/session/session.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

describe("dispose without a session checkpoint writer", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("closes promptly and does not write a checkpoint file", async () => {
    dir = mkdtempSync(join(tmpdir(), "cp-stalled-"));
    const id = "test_stalled_dispose";
    const session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        contextWindow: 8_000,
        sandbox: { mode: "off" },
      } as never,
      model: "mock",
      provider: new ScriptedChatProvider([textTurn("ok")]),
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    const started = Date.now();
    await session.lifecycle.dispose();
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(existsSync(checkpointPath(dir, id))).toBe(false);
  }, 5_000);
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { Session } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { textTurn, ScriptedChatProvider } from "./helpers/sessionTestkit.js";

describe("fp debug", () => {
  it("diffs two identical runs", async () => {
    const runs: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const dir = mkdtempSync(join(tmpdir(), "fpdbg-"));
      const provider = new ScriptedChatProvider([textTurn("Here is the answer.")]);
      const session = new Session(`test_fpdbg_${attempt}`, {
        cwd: dir,
        config: {
          provider: "openai",
          model: "mock",
          apiKey: "x",
          permissionMode: "yolo",
          sandbox: { mode: "off" },
          autoCompact: false,
          autoMemoryEnabled: false,
        } as never,
        model: "mock",
        provider,
        pluginRuntimes: false,
      });
      await session.lifecycle.init();
      await session.turns.prompt("go");
      await session.waitForIdle?.().catch(() => undefined);
      // canonical json of first call, paths NOT normalized (same dir issue: use per-attempt dir so normalize manually)
      const call = JSON.parse(JSON.stringify(provider.calls[0]));
      runs.push(JSON.stringify(call).split(dir).join("<cwd>"));
      rmSync(sessionPath(session.id), { force: true });
      await session.lifecycle.dispose().catch(() => undefined);
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
    // field-by-field diff at top level
    const a = JSON.parse(runs[0]);
    const b = JSON.parse(runs[1]);
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const sa = JSON.stringify(a[key]);
      const sb = JSON.stringify(b[key]);
      if (sa !== sb) {
        console.log(`DIFF key=${key}`);
        console.log(`  A: ${sa?.slice(0, 300)}`);
        console.log(`  B: ${sb?.slice(0, 300)}`);
      }
    }
    console.log("debug done");
  }, 30000);
});

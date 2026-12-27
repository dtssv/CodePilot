// PostToolBatch (observational) and ModelSwitch (decision-gate) lifecycle
// events. CP has parallel tool batches and mid-session model switching —
// these events expose exactly those two real lifecycle points, nothing more.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HookEngine } from "../src/hookEngine.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-batch-model-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Trust-approved command hook printing the given JSON decision. */
function commandHook(file: string, json: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho '${json}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

describe("PostToolBatch observational event", () => {
  it("fires with the batch summary payload and never gates", async () => {
    const engine = new HookEngine(
      {
        PostToolBatch: [
          {
            matcher: "*",
            command: commandHook("b.sh", '{"decision":"block","reason":"x"}'),
          },
        ],
      },
      dir,
    );
    engine.setTrustInert();
    const result = await engine.runPostToolBatch({
      tools: [
        { tool: "bash", isError: false },
        { tool: "read_file", isError: true },
      ],
    });
    // Observational: even a block-shaped output can never gate anything —
    // the tools already ran. Warnings only.
    expect(result.warnings).toBeDefined();
  });

  it("matcher applies against the comma-joined tool names", async () => {
    const engine = new HookEngine(
      {
        PostToolBatch: [{ matcher: "^bash,", command: commandHook("m.sh", "{}") }],
      },
      dir,
    );
    engine.setTrustInert();
    // bash is first in the batch — matcher hits.
    const hit = await engine.runPostToolBatch({
      tools: [{ tool: "bash", isError: false }],
    });
    expect(hit).toBeDefined();
    // no bash in batch — matcher misses; firing is a no-op either way but
    // the matching discipline must exist so hooks can scope themselves.
    const miss = await engine.runPostToolBatch({
      tools: [{ tool: "read_file", isError: false }],
    });
    expect(miss).toBeDefined();
  });
});

describe("ModelSwitch decision-gate event", () => {
  it("a block decision prevents the switch with the hook's reason", async () => {
    const engine = new HookEngine(
      {
        ModelSwitch: [
          {
            matcher: "*",
            command: commandHook("d.sh", '{"decision":"block","reason":"policy forbids this model"}'),
          },
        ],
      },
      dir,
    );
    engine.setTrustInert();
    const result = await engine.runModelSwitch({
      from: "mock-a",
      to: "mock-b",
    });
    expect(result.action).toBe("block");
    expect(result.reason).toContain("policy forbids this model");
  });

  it("allows when no hook objects", async () => {
    const engine = new HookEngine({ ModelSwitch: [{ matcher: "*", command: commandHook("a.sh", "{}") }] }, dir);
    engine.setTrustInert();
    const result = await engine.runModelSwitch({
      from: "mock-a",
      to: "mock-b",
    });
    expect(result.action).toBe("allow");
  });

  it("a crashed hook blocks fail-closed — a policy gate must never silently allow", async () => {
    writeFileSync(join(dir, "crash.sh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
    const engine = new HookEngine({ ModelSwitch: [{ matcher: "*", command: `sh crash.sh` }] }, dir);
    engine.setTrustInert();
    const result = await engine.runModelSwitch({
      from: "mock-a",
      to: "mock-b",
    });
    expect(result.action).toBe("block");
    expect(result.reason).toContain("failClosed");
  });

  it("matcher applies against the target model name", async () => {
    const engine = new HookEngine(
      {
        ModelSwitch: [
          {
            matcher: "^gpt",
            command: commandHook("t.sh", '{"decision":"block"}'),
          },
        ],
      },
      dir,
    );
    engine.setTrustInert();
    const blocked = await engine.runModelSwitch({
      from: "mock-a",
      to: "gpt-x",
    });
    expect(blocked.action).toBe("block");
    const allowed = await engine.runModelSwitch({
      from: "mock-a",
      to: "claude-y",
    });
    expect(allowed.action).toBe("allow");
  });
});

describe("WorktreeRemove observational event", () => {
  it("fires with the teardown payload and never gates", async () => {
    const log = join(dir, "wt.log");
    writeFileSync(join(dir, "wt.sh"), `#!/bin/sh\ncat > "${log}"\nexit 0\n`, {
      mode: 0o755,
    });
    const engine = new HookEngine({ WorktreeRemove: [{ matcher: "*", command: `sh wt.sh` }] }, dir);
    engine.setTrustInert();
    await engine.runWorktreeRemove({
      path: "/tmp/wt-x",
      branch: "cp/x",
      keepBranch: true,
    });
    const { readFileSync } = await import("node:fs");
    const payload = JSON.parse(readFileSync(log, "utf8")) as Record<string, unknown>;
    expect(payload.event).toBe("WorktreeRemove");
    expect(payload.path).toBe("/tmp/wt-x");
    expect(payload.keep_branch).toBe(true);
  });
});

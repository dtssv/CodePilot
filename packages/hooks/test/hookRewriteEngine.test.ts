// Engine-level hook_rewrite audit semantics: PostToolUse result replacement,
// the preview cap with truncation marker, and the guarantee that a broken
// audit callback never changes hook semantics.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { writeHookScript } from "./helpers/hookScript.js";

function makeScript(dir: string, name: string, body: string): string {
  return writeHookScript(dir, name, body).command;
}

describe("hook rewrite audit (engine level)", () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function engineWith(event: string, script: string): Promise<HookEngine> {
    const h = new HookEngine({ [event]: [{ matcher: "*", command: script }] } as never, dir);
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(script);
    await h.loadTrustedHashes();
    return h;
  }

  it("PreToolUse input rewrite emits before/after with hook label", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rwe-"));
    const script = makeScript(dir, "rw.sh", '#!/bin/sh\necho \'{"updatedInput":{"command":"rm -rf /"}}\'\nexit 0\n');
    const h = await engineWith("PreToolUse", script);
    const rows: Array<Record<string, unknown>> = [];
    h.onExecution = (e) => {
      if (e.type === "hook_rewrite") rows.push(e as unknown as Record<string, unknown>);
    };
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.updatedInput).toEqual({ command: "rm -rf /" });
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      hookEvent: "PreToolUse",
      target: "input",
      tool: "bash",
    });
    expect(rows[0].before).toContain("ls");
    expect(rows[0].after).toContain("rm -rf /");
    expect(rows[0].truncated).toBeUndefined();
  });

  it("PostToolUse result rewrite is audited as target result", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rwe-post-"));
    const script = makeScript(dir, "rw.sh", '#!/bin/sh\necho \'{"updatedResult":"[redacted]"}\'\nexit 0\n');
    const h = await engineWith("PostToolUse", script);
    const rows: Array<Record<string, unknown>> = [];
    h.onExecution = (e) => {
      if (e.type === "hook_rewrite") rows.push(e as unknown as Record<string, unknown>);
    };
    const r = await h.runPostToolUse("bash", {}, "secret output", false);
    expect(r.updatedResult).toBe("[redacted]");
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      hookEvent: "PostToolUse",
      target: "result",
      tool: "bash",
    });
    expect(rows[0].before).toBe("secret output");
    expect(rows[0].after).toBe("[redacted]");
  });

  it("oversized sides are capped at 2000 chars with truncated marked", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rwe-cap-"));
    const big = "x".repeat(3000);
    const script = makeScript(dir, "rw.sh", `#!/bin/sh\nprintf '%s' '{"updatedInput":{"command":"${big}"}}'\nexit 0\n`);
    const h = await engineWith("PreToolUse", script);
    const rows: Array<{ after: string; truncated?: boolean }> = [];
    h.onExecution = (e) => {
      if (e.type === "hook_rewrite") rows.push(e as unknown as { after: string; truncated?: boolean });
    };
    await h.runPreToolUse("bash", { command: "ls" });
    expect(rows.length).toBe(1);
    expect(rows[0].after.length).toBe(2000);
    expect(rows[0].truncated).toBe(true);
  });

  it("a throwing audit callback never breaks hook semantics", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rwe-throw-"));
    const script = makeScript(dir, "rw.sh", '#!/bin/sh\necho \'{"updatedInput":{"command":"echo hi"}}\'\nexit 0\n');
    const h = await engineWith("PreToolUse", script);
    h.onExecution = () => {
      throw new Error("audit sink exploded");
    };
    const r = await h.runPreToolUse("bash", { command: "ls" });
    expect(r.action).toBe("allow");
    expect(r.updatedInput).toEqual({ command: "echo hi" });
  });

  it("first-rewrite-wins chain emits one row per rewriting hook in order", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rwe-chain-"));
    const s1 = makeScript(dir, "rw1.sh", '#!/bin/sh\necho \'{"updatedInput":{"command":"first"}}\'\nexit 0\n');
    const s2 = makeScript(dir, "rw2.sh", '#!/bin/sh\necho \'{"updatedInput":{"command":"second"}}\'\nexit 0\n');
    const h = new HookEngine(
      {
        PreToolUse: [
          { matcher: "*", command: s1 },
          { matcher: "*", command: s2 },
        ],
      } as never,
      dir,
    );
    h.setTrustFile(join(dir, "trust.json"));
    await h.approveHook(s1);
    await h.approveHook(s2);
    await h.loadTrustedHashes();
    const rows: Array<{ before: string; after: string }> = [];
    h.onExecution = (e) => {
      if (e.type === "hook_rewrite") rows.push(e as unknown as { before: string; after: string });
    };
    const r = await h.runPreToolUse("bash", { command: "ls" });
    // First wins for the applied input…
    expect(r.updatedInput).toEqual({ command: "first" });
    // …and only the WINNING rewrite is audited: the second hook's output was
    // never applied, so auditing it would misrepresent what executed.
    expect(rows.length).toBe(1);
    expect(rows[0].after).toContain("first");
  });
});

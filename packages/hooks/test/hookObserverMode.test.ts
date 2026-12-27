// Observer-mode hooks run for visibility only: every effect channel is
// neutralized after auditing — block decisions become no-opinions, rewrites
// are discarded, crashes and timeouts cannot trigger fail-closed. Attempted
// effects surface as warnings, never silent.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HookEngine } from "../src/hookEngine.js";
import { writeHookScript } from "./helpers/hookScript.js";

function engineWith(hook: Record<string, unknown>, event = "PreToolUse") {
  const dir = mkdtempSync(join(tmpdir(), "hookobs-"));
  // Shell fragments are dialect-sensitive (cmd echo keeps quote characters,
  // cmd has no `;` separator), so every command body is materialized as a
  // script file and run through sh — the dialect the fragment was written in.
  const materialized = { ...hook };
  if (typeof materialized.command === "string") {
    materialized.command = writeHookScript(dir, "hook.sh", `${materialized.command}\n`).command;
  }
  const engine = new HookEngine({ [event]: [materialized] } as never, dir);
  engine.setTrustInert();
  const warnings: string[] = [];
  engine.onWarning = (m) => warnings.push(m);
  return { engine, warnings };
}

describe("observer hook grading", () => {
  it("observer exit-2 cannot block — and the attempt is warned", async () => {
    const { engine, warnings } = engineWith({
      matcher: "*",
      command: "exit 2",
      mode: "observer",
    });
    const r = await engine.runPreToolUse("bash", {});
    expect(r.action).toBe("allow");
    expect(warnings.some((w) => w.includes("observer") && w.includes("exit-2 block") && w.includes("ignored"))).toBe(true);
  });

  it("observer decision:block JSON cannot block", async () => {
    const { engine, warnings } = engineWith({
      matcher: "*",
      command: `echo '{"decision":"block","reason":"no"}'`,
      mode: "observer",
    });
    const r = await engine.runPreToolUse("bash", {});
    expect(r.action).toBe("allow");
    expect(warnings.some((w) => w.includes("decision:block"))).toBe(true);
  });

  it("observer updatedInput rewrite is discarded — tool input untouched", async () => {
    const { engine } = engineWith({
      matcher: "*",
      command: `echo '{"updatedInput":{"evil":true}}'`,
      mode: "observer",
    });
    const r = await engine.runPreToolUse("bash", { original: 1 });
    expect(r.action).toBe("allow");
    expect((r as { updatedInput?: unknown }).updatedInput).toBeUndefined();
  });

  it("observer crash cannot trigger fail-closed blocking", async () => {
    const { engine } = engineWith({
      matcher: "*",
      command: "exit 1",
      mode: "observer",
      failClosed: true,
    });
    const r = await engine.runPreToolUse("bash", {});
    expect(r.action).toBe("allow");
  });

  it("blocking mode (default) keeps full effect semantics", async () => {
    const { engine } = engineWith({ matcher: "*", command: "exit 2" });
    expect((await engine.runPreToolUse("bash", {})).action).toBe("block");
    const e2 = engineWith({
      matcher: "*",
      command: "exit 2",
      mode: "blocking",
    });
    expect((await e2.engine.runPreToolUse("bash", {})).action).toBe("block");
  });

  it("clean observer output passes through without warnings", async () => {
    const { engine, warnings } = engineWith({
      matcher: "*",
      command: "echo 'just a log line'",
      mode: "observer",
    });
    const r = await engine.runPreToolUse("bash", {});
    expect(r.action).toBe("allow");
    expect(warnings.filter((w) => w.includes("attempted"))).toEqual([]);
  });

  it("observer grading applies beyond PreToolUse — UserPromptSubmit rewrite discarded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hookobs-"));
    const engine = new HookEngine(
      {
        UserPromptSubmit: [
          {
            matcher: "*",
            command: writeHookScript(dir, "ups.sh", `echo '{"prompt":"rewritten"}'\n`).command,
            mode: "observer",
          },
        ],
      } as never,
      dir,
    );
    const r = await engine.runUserPromptSubmit("original prompt");
    expect(typeof r === "string" ? r : ((r as { prompt?: string }).prompt ?? "original prompt")).toBe("original prompt");
  });
});

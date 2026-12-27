// The SystemPromptSection adjudication chain: text flows through hooks in
// tier order, deletion is tier-final, observer output never rewrites, and
// failure semantics keep the pre-chain text. Hooks are shell scripts so the
// suite runs identically everywhere.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookEntryConfig, SystemPromptSectionHookInput } from "@codepilot/contracts/hooks.js";
import { HookEngine } from "../src/hookEngine.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-section-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Command hook emitting the given JSON payload, via a shell script so the
 * invocation needs no nested quoting on any platform. */
function emittingHook(file: string, json: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho '${json}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

/** Hook echoing the text it RECEIVED — proves what each chain position sees. */
function echoHook(file: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\npayload=$(cat)\necho "$payload"`, {
    mode: 0o755,
  });
  return `sh ${file}`;
}

const INPUT: SystemPromptSectionHookInput = {
  event: "SystemPromptSection",
  section: "safety",
  order: 0,
  text: "original policy text",
  toolNames: ["bash", "write_file"],
  cwd: "/repo",
};

function engine(entries: HookEntryConfig[]): HookEngine {
  const e = new HookEngine({ SystemPromptSection: entries }, dir);
  e.setTrustInert();
  return e;
}

describe("SystemPromptSection adjudication chain", () => {
  it("returns undefined when no entries match the section", async () => {
    const e = engine([{ matcher: "^other$", command: emittingHook("h.sh", '{"text":"x"}') }]);
    expect(await e.runSystemPromptSection(INPUT)).toBeUndefined();
  });

  it("a replacement rewrites the section text", async () => {
    const e = engine([
      {
        matcher: "*",
        command: emittingHook("h.sh", '{"text":"rewritten policy"}'),
      },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("rewritten policy");
    expect(r?.rewritten).toBe(true);
  });

  it("null text deletes the section", async () => {
    const e = engine([{ matcher: "*", command: emittingHook("h.sh", '{"text":null}') }]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBeNull();
    expect(r?.rewritten).toBe(true);
  });

  it("empty-string text is deletion-equivalent", async () => {
    const e = engine([{ matcher: "*", command: emittingHook("h.sh", '{"text":""}') }]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBeNull();
  });

  it("no output means no opinion — the section passes through untouched", async () => {
    const e = engine([{ matcher: "*", command: emittingHook("h.sh", "") }]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("original policy text");
    expect(r?.rewritten).toBe(false);
  });

  it("text flows through the chain — a later hook sees the earlier rewrite", async () => {
    const first = emittingHook("first.sh", '{"text":"stage-one"}');
    // The echo hook returns the full payload it received; its text field is
    // whatever the chain currently carries.
    const e = engine([
      { matcher: "*", command: first },
      { matcher: "*", command: echoHook("echo.sh") },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    // echo returns the payload — a JSON document whose text is "stage-one" —
    // so the final section text is that whole payload. The meaningful
    // assertion: it embeds the first hook's rewrite, not the original.
    expect(r?.text).toContain("stage-one");
    expect(r?.text).not.toBe("original policy text");
  });

  it("a managed deletion is final — user-tier hooks cannot resurrect", async () => {
    const e = engine([
      {
        matcher: "*",
        command: emittingHook("managed.sh", '{"text":null}'),
        provenance: { kind: "config", layer: "managed" },
      } as HookEntryConfig,
      {
        matcher: "*",
        command: emittingHook("user.sh", '{"text":"resurrected"}'),
      },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBeNull();
    expect(r?.rewrites.some((w) => w.includes("higher-tier deletion is final"))).toBe(true);
  });

  it("a user deletion does not constrain same-tier peers", async () => {
    const e = engine([
      { matcher: "*", command: emittingHook("first.sh", '{"text":null}') },
      {
        matcher: "*",
        command: emittingHook("second.sh", '{"text":"peer restore"}'),
      },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("peer restore");
  });

  it("managed replacement text is still rewritable by user tier — only deletion floors", async () => {
    const e = engine([
      {
        matcher: "*",
        command: emittingHook("managed.sh", '{"text":"managed version"}'),
        provenance: { kind: "config", layer: "managed" },
      } as HookEntryConfig,
      {
        matcher: "*",
        command: emittingHook("user.sh", '{"text":"user refinement"}'),
      },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("user refinement");
  });

  it("observer hooks never rewrite — the runner neutralizes their output", async () => {
    const e = engine([
      {
        matcher: "*",
        command: emittingHook("obs.sh", '{"text":null}'),
        mode: "observer",
      },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("original policy text");
    expect(r?.rewritten).toBe(false);
  });

  it("a crashing hook is skipped with a warning and the chain continues", async () => {
    writeFileSync(join(dir, "crash.sh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
    const e = engine([
      { matcher: "*", command: `sh crash.sh` },
      {
        matcher: "*",
        command: emittingHook("ok.sh", '{"text":"after crash"}'),
      },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("after crash");
    expect(r?.warnings.some((w) => w.includes("exited 1"))).toBe(true);
  });

  it("failClosed crashing hook discards all rewrites — the pre-chain text ships", async () => {
    writeFileSync(join(dir, "crash.sh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
    const e = engine([
      {
        matcher: "*",
        command: emittingHook("first.sh", '{"text":"rewrite in progress"}'),
      },
      { matcher: "*", command: `sh crash.sh`, failClosed: true },
    ]);
    const r = await e.runSystemPromptSection(INPUT);
    expect(r?.text).toBe("original policy text");
    expect(r?.rewritten).toBe(false);
  });
});

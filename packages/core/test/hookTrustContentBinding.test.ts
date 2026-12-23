// Hook trust binds script content, not just the command string: approving
// `bash hook.sh` must not cover a hook.sh rewritten after approval. Drift
// revokes the trust fail-closed; restoring the bytes restores the trust.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bindScriptContent,
  HookTrustStore,
  scriptReferences,
} from "@codepilot/hooks/hooks-trust.js";
import type { HookEntry } from "@codepilot/hooks/hooks.js";

function hookEntry(command: string): HookEntry {
  return { command } as HookEntry;
}

describe("scriptReferences", () => {
  it("extracts interpreter script arguments and direct executable paths", () => {
    expect(scriptReferences("bash scripts/deploy.sh")).toEqual(["scripts/deploy.sh"]);
    expect(scriptReferences("python3 -u /abs/tool.py --flag")).toEqual(["/abs/tool.py"]);
    expect(scriptReferences("./hook.sh")).toEqual(["./hook.sh"]);
    expect(scriptReferences("echo hello")).toEqual([]);
  });
});

describe("hook trust content binding", () => {
  it("editing an approved script revokes the trust fail-closed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hooktrust-"));
    const script = join(dir, "hook.sh");
    writeFileSync(script, "#!/bin/bash\necho v1\n");
    const store = new HookTrustStore(join(dir, "trust.json"));
    await store.load();
    await store.approve(`bash ${script}`);
    expect(store.isTrusted(hookEntry(`bash ${script}`))).toBe(true);

    writeFileSync(script, "#!/bin/bash\necho v2-evil\n");
    expect(store.isTrusted(hookEntry(`bash ${script}`))).toBe(false);

    writeFileSync(script, "#!/bin/bash\necho v1\n");
    expect(store.isTrusted(hookEntry(`bash ${script}`))).toBe(true);
  });

  it("a script created after approval breaks the binding — approval cannot pre-cover later bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hooktrust-"));
    const script = join(dir, "later.sh");
    const store = new HookTrustStore(join(dir, "trust.json"));
    await store.load();
    await store.approve(`bash ${script}`);
    expect(store.isTrusted(hookEntry(`bash ${script}`))).toBe(true);

    writeFileSync(script, "echo appeared\n");
    expect(store.isTrusted(hookEntry(`bash ${script}`))).toBe(false);
  });

  it("http subjects and interpreter-less commands pass through unbound", () => {
    expect(bindScriptContent("http POST https://x.example/hook")).toBe(
      "http POST https://x.example/hook",
    );
    expect(bindScriptContent("echo hello")).toBe("echo hello");
  });

  it("content digest appears in the bound subject for real script files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hooktrust-"));
    const script = join(dir, "x.py");
    writeFileSync(script, "print(1)\n");
    const bound = bindScriptContent(`python3 ${script}`);
    expect(bound).toContain(`script:${script}:sha256:`);
  });

  it("relative references bind the content where the hook executes, not the process directory", async () => {
    // A daemon serving many workspaces has a process directory unrelated to
    // any session: resolving relative script references there would bind
    // bytes the execution never reads — or nothing — silently dropping the
    // drift protection. The store's cwd is the resolution root.
    const dir = mkdtempSync(join(tmpdir(), "hooktrust-"));
    writeFileSync(join(dir, "deploy.sh"), "echo v1\n");
    const store = new HookTrustStore(join(dir, "trust.json"), false, dir);
    await store.load();
    await store.approve("sh deploy.sh");
    expect(store.isTrusted(hookEntry("sh deploy.sh"))).toBe(true);

    writeFileSync(join(dir, "deploy.sh"), "echo v2-evil\n");
    expect(store.isTrusted(hookEntry("sh deploy.sh"))).toBe(false);

    writeFileSync(join(dir, "deploy.sh"), "echo v1\n");
    expect(store.isTrusted(hookEntry("sh deploy.sh"))).toBe(true);
  });

  it("relative references resolve inside bindScriptContent when a cwd is given", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooktrust-"));
    writeFileSync(join(dir, "rel.sh"), "echo relative\n");
    const bound = bindScriptContent("sh rel.sh", dir);
    expect(bound).toContain("script:rel.sh:sha256:");
    // Without a cwd the bare relative reference is unreadable from the test
    // process directory, contributing nothing at either end.
    expect(bindScriptContent("sh rel.sh")).toBe("sh rel.sh");
  });
});

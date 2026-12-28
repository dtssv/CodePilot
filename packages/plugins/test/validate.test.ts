// Offline plugin validation: the scan must catch what the loader only
// tolerates silently — uncompilable matchers, shadowed handlers, missing
// module files, duplicate section names — while passing a well-formed plugin
// clean. Execution-free is part of the contract: validation must never run
// plugin code.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatValidationReport, validatePlugin, validatePluginLoad } from "../src/validate.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";
import { parsePluginManifest } from "../src/manifestSchema.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plugin-validate-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeManifest(manifest: Record<string, unknown>): void {
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
}

function baseManifest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "p", description: "test plugin", version: "1.0.0", ...extra };
}

describe("validatePlugin", () => {
  it("passes a well-formed plugin with zero issues", async () => {
    writeManifest(
      baseManifest({
        hooks: {
          PreToolUse: [{ matcher: "bash|write_file", command: "echo check" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(true);
    expect(r.issues).toEqual([]);
    expect(r.pluginName).toBe("p");
    expect(r.capabilities?.summary).toContain("hooks");
  });

  it("fails when plugin.json is missing", async () => {
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues[0]!.code).toBe("manifest-missing");
  });

  it("fails on a schema-invalid manifest with the schema reason", async () => {
    writeManifest({ name: "p" }); // description/version missing
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues[0]!.code).toBe("manifest-schema");
    expect(r.issues[0]!.message).toContain("invalid manifest");
  });

  it("fails on a matcher that does not compile as a regex", async () => {
    writeManifest(
      baseManifest({
        hooks: {
          PreToolUse: [{ matcher: "bash(", command: "echo check" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    const issue = r.issues.find((i) => i.code === "hook-matcher-regex");
    expect(issue).toBeDefined();
    expect(issue!.severity).toBe("error");
    expect(issue!.where).toBe("hooks.PreToolUse[0]");
  });

  it("accepts discriminator-style matchers: star, bare values, /regex/ form", async () => {
    writeManifest(
      baseManifest({
        hooks: {
          SessionStart: [
            { matcher: "*", command: "echo a" },
            { matcher: "startup", command: "echo b" },
            { matcher: "/^compact/", command: "echo c" },
          ],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.issues.filter((i) => i.code === "hook-matcher-regex")).toEqual([]);
  });

  it("warns when one entry declares multiple handlers — dispatch is first-wins", async () => {
    writeManifest(
      baseManifest({
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              command: "echo a",
              http: "https://example.com/hook",
            },
          ],
        },
      }),
    );
    const r = await validatePlugin(dir);
    const issue = r.issues.find((i) => i.code === "hook-multiple-handlers");
    expect(issue).toBeDefined();
    expect(issue!.severity).toBe("warning");
    expect(r.ok).toBe(true); // warning alone does not fail the plugin
  });

  it("warns on tier declared for a notification event", async () => {
    writeManifest(
      baseManifest({
        hooks: {
          PreToolUse: [{ matcher: "*", command: "echo a", tier: "user" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.issues.some((i) => i.code === "hook-tier-on-notification-event")).toBe(true);
  });

  it("accepts tier on adjudication events without a warning", async () => {
    writeManifest(
      baseManifest({
        hooks: {
          PermissionCheck: [{ matcher: "*", command: "echo a", tier: "builtin" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.issues.filter((i) => i.code === "hook-tier-on-notification-event")).toEqual([]);
  });

  it("fails on duplicate prompt-section names within the plugin", async () => {
    writeManifest(
      baseManifest({
        contributes: {
          promptSections: [
            { name: "compliance", order: 1500, text: "a" },
            { name: "compliance", order: 1600, text: "b" },
          ],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.code === "prompt-section-duplicate-name")).toBe(true);
  });

  it("fails when a dynamicModule file does not exist", async () => {
    writeManifest(
      baseManifest({
        contributes: {
          promptSections: [{ name: "dynamic", order: 1500, dynamicModule: "missing.js" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.code === "prompt-section-module-missing")).toBe(true);
  });

  it("passes when the dynamicModule file exists", async () => {
    writeFileSync(join(dir, "section.js"), "export function render() { return 'x'; }\n");
    writeManifest(
      baseManifest({
        contributes: {
          promptSections: [{ name: "dynamic", order: 1500, dynamicModule: "section.js" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.issues.filter((i) => i.severity === "error")).toEqual([]);
  });

  it("fails when the runtime module file does not exist", async () => {
    writeManifest(baseManifest({ runtime: "no-such-runtime.js" }));
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.code === "runtime-module-missing")).toBe(true);
  });

  it("fails when a contributed tool module file does not exist", async () => {
    writeManifest(baseManifest({ contributes: { tools: ["tools/missing.js"] } }));
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues.some((i) => i.code === "tool-module-missing")).toBe(true);
  });

  it("warns on permission violations: shipped capability without declaration", async () => {
    writeManifest(
      baseManifest({
        permissions: ["hooks"], // declares hooks but ALSO ships runtime → violation
        runtime: undefined,
        mcpServers: { srv: { command: "echo", args: [] } },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.issues.some((i) => i.code === "permission-undeclared-capability" && i.message.includes("mcp"))).toBe(true);
  });

  it("order below 1000 is caught at the schema layer", async () => {
    writeManifest(
      baseManifest({
        contributes: {
          promptSections: [{ name: "x", order: 500, text: "bad" }],
        },
      }),
    );
    const r = await validatePlugin(dir);
    expect(r.ok).toBe(false);
    expect(r.issues[0]!.code).toBe("manifest-schema");
  });

  it("attaches the capability summary for the human report", async () => {
    mkdirSync(join(dir, "skills"));
    writeFileSync(join(dir, "skills", "s1.md"), "# skill\n");
    writeManifest(baseManifest({}));
    const r = await validatePlugin(dir);
    expect(r.capabilities).toBeDefined();
    const human = formatValidationReport(r);
    expect(human).toContain("PASS");
    expect(human).toContain("capabilities:");
  });

  it("the human format renders FAIL with per-issue lines", async () => {
    writeManifest(
      baseManifest({
        hooks: { PreToolUse: [{ matcher: "bad(", command: "echo x" }] },
      }),
    );
    const r = await validatePlugin(dir);
    const human = formatValidationReport(r);
    expect(human).toContain("FAIL");
    expect(human).toContain("hook-matcher-regex");
    expect(human).toContain("hooks.PreToolUse[0]");
  });
});

describe.skipIf(!isolatedWorkerSandboxAvailable)("validatePluginLoad", () => {
  function manifestWithRuntime(): Record<string, unknown> {
    return baseManifest({
      runtime: { module: "./runtime.mjs", name: "probe" },
      permissions: ["runtime"],
    });
  }

  async function loadIssues(): Promise<import("../src/validate.js").PluginValidationIssue[]> {
    const text = await import("node:fs/promises").then((fs) => fs.readFile(join(dir, "plugin.json"), "utf-8"));
    const parsed = parsePluginManifest(text);
    if (!parsed.ok) throw new Error("fixture manifest must parse");
    return validatePluginLoad(dir, parsed.manifest);
  }

  it("a loadable runtime passes with zero issues", async () => {
    writeManifest(manifestWithRuntime());
    writeFileSync(
      join(dir, "runtime.mjs"),
      "export default { name: 'probe', create() { return { name: 'probe', async prompt() { return { events: [], stopReason: 'end_turn' }; } }; } };\n",
    );
    const issues = await loadIssues();
    expect(issues).toEqual([]);
  }, 20_000);

  it("a runtime that throws at module scope fails with runtime-load-failed", async () => {
    writeManifest(manifestWithRuntime());
    writeFileSync(join(dir, "runtime.mjs"), "throw new Error('module-scope boom');\n");
    const issues = await loadIssues();
    expect(issues.length).toBe(1);
    expect(issues[0]!.severity).toBe("error");
    expect(issues[0]!.code).toBe("runtime-load-failed");
  }, 20_000);

  it("a runtime with a syntax error fails the load probe", async () => {
    writeManifest(manifestWithRuntime());
    writeFileSync(join(dir, "runtime.mjs"), "export default { this is not javascript\n");
    const issues = await loadIssues();
    expect(issues.length).toBe(1);
    expect(issues[0]!.code).toBe("runtime-load-failed");
  }, 20_000);

  it("a plugin without a runtime declaration has nothing to load", async () => {
    writeManifest(baseManifest());
    const issues = await loadIssues();
    expect(issues).toEqual([]);
  });
});

// loadConfigWithSources without a cwd has no project context: every project
// layer is skipped, and the user-level config must still load in full rather
// than crashing path resolution on undefined.

import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfigWithSources } from "@codepilot/config/load.js";

describe("loadConfigWithSources without a project cwd", () => {
  it("loads the user config layer instead of throwing", async () => {
    const home = mkdtempSync(join(tmpdir(), "cp-nocwd-"));
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    writeFileSync(
      join(home, ".codepilot", "config.json"),
      JSON.stringify({
        providers: {
          acme: {
            provider: "openai",
            baseURL: "https://x.test",
            apiKey: "k",
            models: ["m1"],
          },
        },
      }),
    );
    const result = await loadConfigWithSources(undefined, undefined, {
      homeDir: home,
    });
    expect(Object.keys(result.config.providers ?? {})).toContain("acme");
  });

  it("still loads project layers when a cwd is present", async () => {
    const home = mkdtempSync(join(tmpdir(), "cp-nocwd-h-"));
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    writeFileSync(join(home, ".codepilot", "config.json"), JSON.stringify({}));
    const project = mkdtempSync(join(tmpdir(), "cp-nocwd-p-"));
    mkdirSync(join(project, ".codepilot"), { recursive: true });
    writeFileSync(join(project, ".codepilot", "config.json"), JSON.stringify({ maxTurns: 7 }));
    const result = await loadConfigWithSources(project, undefined, {
      homeDir: home,
    });
    expect(result.config.maxTurns).toBe(7);
  });
});

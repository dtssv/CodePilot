import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { homedir } from "node:os";
import { loadConfigWithSources } from "@codepilot/core";

it("probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "cp-probe-"));
  const home = join(root, "home");
  const cwd = join(root, "repo");
  mkdirSync(join(home, ".codepilot"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEPILOT_HOME = home;
  process.env.CODEPILOT_MANAGED_CONFIG = join(root, "managed.json");
  writeFileSync(join(home, ".codepilot", "config.json"), JSON.stringify({ provider: "openai", model: "gpt-5", apiKey: "sk" }));
  console.log("homedir():", homedir());
  console.log("env HOME:", process.env.HOME);
  const r = await loadConfigWithSources(cwd);
  console.log("provider:", r.config.provider, "sources:", r.sources.map((s) => s.name).join(","));
});

// The isolated plugin worker must not inherit credential-shaped environment
// variables: isolation is the operator's explicit trust boundary, and a
// worker holding OPENAI_API_KEY voids it exactly where it matters.

import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scrubbedWorkerEnv } from "../src/isolatedRuntime.js";

describe("scrubbedWorkerEnv", () => {
  it("drops credential-shaped variables and keeps operational ones", () => {
    const env = scrubbedWorkerEnv({
      PATH: "/usr/bin",
      HOME: "/home/x",
      HTTP_PROXY: "http://proxy",
      OPENAI_API_KEY: "sk-live",
      ANTHROPIC_API_KEY: "sk-ant",
      AWS_SECRET_ACCESS_KEY: "aws",
      GITHUB_TOKEN: "ghp_x",
      NPM_TOKEN: "npm",
      MY_PASSWORD: "pw",
      STRIPE_SECRET: "sk",
      CUSTOM_AUTH: "bearer",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/x");
    expect(env.HTTP_PROXY).toBe("http://proxy");
    for (const secret of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "NPM_TOKEN",
      "MY_PASSWORD",
      "STRIPE_SECRET",
      "CUSTOM_AUTH",
    ]) {
      expect(env[secret]).toBeUndefined();
    }
  });

  it("a forked child process sees the scrubbed environment, not the parent's secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "envscrub-"));
    const probe = join(dir, "probe.mjs");
    writeFileSync(probe, `process.send?.({ key: process.env.PROBE_SECRET ?? null, path: process.env.PATH ?? null });`);
    const result = await new Promise<{
      key: string | null;
      path: string | null;
    }>((resolve, reject) => {
      const child = fork(probe, [], {
        stdio: ["ignore", "inherit", "inherit", "ipc"],
        env: {
          ...scrubbedWorkerEnv({ PATH: "/usr/bin", PROBE_SECRET: "leak-me" }),
        },
      });
      child.on("message", (m) => resolve(m as { key: string | null; path: string | null }));
      child.on("error", reject);
      setTimeout(() => reject(new Error("probe timeout")), 5000);
    });
    expect(result.key).toBeNull();
    expect(result.path).toBe("/usr/bin");
  });
});

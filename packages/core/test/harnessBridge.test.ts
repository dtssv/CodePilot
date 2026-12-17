// Tests for the harness_bridge tool: command construction, JSON output
// extraction, subprocess execution (echo harness), timeout, truncation,
// and error handling. Sandbox mode "off" throughout — no real harness CLIs
// are required (custom harnesses use /bin/sh builtins).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  harnessBridgeTool,
  buildHarnessCommand,
  extractHarnessOutput,
  scrubChildEnv,
  isSecretEnvKey,
} from "@codepilot/subagent/harnessBridge.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

describe("buildHarnessCommand", () => {
  it("builds the claude-code one-shot command with a quoted prompt", () => {
    const r = buildHarnessCommand({ harness: "claude-code", prompt: "fix the bug" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.command).toBe("claude -p --output-format json 'fix the bug'");
    }
  });

  it("builds the codex exec command", () => {
    const r = buildHarnessCommand({ harness: "codex", prompt: "add tests" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.command).toBe("codex exec 'add tests'");
    }
  });

  it("shell-quotes prompts containing quotes and shell metacharacters", () => {
    const r = buildHarnessCommand({
      harness: "codex",
      prompt: "it's got $HOME and `backticks`; rm -rf /",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
 // Single-quote style: no unquoted metacharacters survive.
      expect(r.command).toBe(
        "codex exec 'it'\\''s got $HOME and `backticks`; rm -rf /'"
      );
    }
  });

  it("builds a custom command with extra args before the prompt", () => {
    const r = buildHarnessCommand({
      harness: "custom",
      custom_command: "my-agent",
      custom_args: ["--mode", "fast"],
      prompt: "do the thing",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.command).toBe("my-agent '--mode' 'fast' 'do the thing'");
    }
  });

  it("rejects a custom harness without custom_command", () => {
    const r = buildHarnessCommand({ harness: "custom", prompt: "x" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("custom_command");
  });

  it("rejects an unknown harness", () => {
    const r = buildHarnessCommand({
      harness: "nope" as never,
      prompt: "x",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("unknown harness");
  });
});

describe("extractHarnessOutput", () => {
  it("parses claude-code's JSON envelope and returns the result field", () => {
    const stdout = JSON.stringify({
      type: "result",
      result: "all done",
      is_error: false,
    });
    expect(extractHarnessOutput("claude-code", stdout)).toBe("all done");
  });

  it("falls back to raw stdout when claude-code output is not JSON", () => {
    expect(extractHarnessOutput("claude-code", "plain text out")).toBe(
      "plain text out"
    );
  });

  it("returns raw stdout for codex and custom", () => {
    expect(extractHarnessOutput("codex", "raw codex out")).toBe("raw codex out");
    expect(extractHarnessOutput("custom", "raw custom out")).toBe("raw custom out");
  });
});

describe("scrubChildEnv", () => {
  it("drops secret-looking keys by default, keeps the rest", () => {
    const env = {
      PATH: "/usr/bin",
      HOME: "/home/x",
      OPENAI_API_KEY: "sk-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      GITHUB_TOKEN: "ghp_x",
      DB_PASSWORD: "p",
      MY_CREDENTIAL: "c",
      SESSION_SECRET: "s",
      LANG: "en_US.UTF-8",
    };
    const out = scrubChildEnv(env);
    expect(out.PATH).toBe("/usr/bin");
    expect(out.HOME).toBe("/home/x");
    expect(out.LANG).toBe("en_US.UTF-8");
    expect(out.OPENAI_API_KEY).toBeUndefined();
    expect(out.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.DB_PASSWORD).toBeUndefined();
    expect(out.MY_CREDENTIAL).toBeUndefined();
    expect(out.SESSION_SECRET).toBeUndefined();
  });

  it("envKeep adds specific secret-looking keys back", () => {
    const out = scrubChildEnv(
      { OPENAI_API_KEY: "sk", OTHER_TOKEN: "t" },
      { envKeep: ["OPENAI_API_KEY"] },
    );
    expect(out.OPENAI_API_KEY).toBe("sk");
    expect(out.OTHER_TOKEN).toBeUndefined();
  });

  it("envScrub force-removes additional non-secret-looking keys", () => {
    const out = scrubChildEnv(
      { PATH: "/usr/bin", INTERNAL_URL: "http://x" },
      { envScrub: ["INTERNAL_URL"] },
    );
    expect(out.PATH).toBe("/usr/bin");
    expect(out.INTERNAL_URL).toBeUndefined();
  });

  it("scrubSecrets: false inherits the full env unchanged", () => {
    const env = { PATH: "/usr/bin", OPENAI_API_KEY: "sk" };
    const out = scrubChildEnv(env, { scrubSecrets: false });
    expect(out.OPENAI_API_KEY).toBe("sk");
    expect(out.PATH).toBe("/usr/bin");
  });

  it("isSecretEnvKey flags secret-looking names", () => {
    expect(isSecretEnvKey("OPENAI_API_KEY")).toBe(true);
    expect(isSecretEnvKey("token")).toBe(true);
    expect(isSecretEnvKey("PASSWORD")).toBe(true);
    expect(isSecretEnvKey("PATH")).toBe(false);
    expect(isSecretEnvKey("HOME")).toBe(false);
  });
});

describe("harness_bridge execution", () => {
  let dir: string;
  const ctx = (): ToolContext => ({
    cwd: dir,
    artifact: async () => "art_x",
    readArtifact: async () => "",
    sandbox: resolveSandbox({ mode: "off" }, dir ?? "/tmp"),
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cpharness-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("runs a custom echo harness and returns its stdout", async () => {
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "echo harness-says:",
        prompt: "hello world",
      },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("harness-says: hello world");
  });

  it("refuses at max delegation depth so it can't sidestep the task fork-bomb guard", async () => {
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "echo should-not-run:",
        prompt: "deep work",
      },
      // Depth 3 with the default subagentMaxDepth of 3 → at the ceiling.
      { ...ctx(), subagentDepth: 3 },
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/would exceed the max delegation depth 3/);
    expect(r.content).not.toContain("should-not-run");
  });

  it("honours a configured subagentMaxDepth for the harness depth guard", async () => {
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "echo nope:",
        prompt: "x",
      },
      { ...ctx(), subagentDepth: 1, config: { subagentMaxDepth: 1 } as never },
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/exceed the max delegation depth 1/);
  });

  it("captures stderr and non-zero exit codes as errors", async () => {
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "sh",
        custom_args: ["-c", "echo oops >&2; exit 3; echo"],
        prompt: "",
      },
      ctx()
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("[exit 3]");
    expect(r.content).toContain("oops");
  });

  it("reports command-not-found for a missing CLI", async () => {
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "definitely-not-a-real-cli-xyz",
        prompt: "hi",
      },
      ctx()
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/exit 127|not found|ENOENT/);
  });

  it("enforces the timeout and kills the subprocess", async () => {
    const start = Date.now();
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "sh",
        custom_args: ["-c", "sleep 60"],
        prompt: "",
        timeout_ms: 500,
      },
      ctx()
    );
    const elapsed = Date.now() - start;
    expect(r.isError).toBe(true);
    expect(r.content).toContain("timed out after 500ms");
 // Should have been killed promptly, not after the full 60s sleep.
 // CI runners can be slow to reap; keep a generous upper bound.
    expect(elapsed).toBeLessThan(25_000);
  }, 30_000);

  it("truncates output at 100KB", async () => {
 // Emit ~200KB of 'x' on stdout via a POSIX one-liner.
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "sh",
        custom_args: [
          "-c",
          "head -c 200000 /dev/zero | tr '\\0' x; echo",
        ],
        prompt: "",
      },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("output truncated at 102,400 chars");
    expect(r.content.length).toBeLessThan(110_000);
  }, 15_000);

  it("errors when custom_command is missing for a custom harness", async () => {
    const r = await harnessBridgeTool.execute(
      { harness: "custom", prompt: "hi" },
      ctx()
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("custom_command");
  });

  it("reports an unknown harness as an error", async () => {
    const r = await harnessBridgeTool.execute(
      { harness: "wat" as never, prompt: "hi" },
      ctx()
    );
    expect(r.isError).toBe(true);
    expect(r.content).toContain("unknown harness");
  });

  it("extracts claude-code JSON envelopes end-to-end (fake claude CLI)", async () => {
// Stands in for the `claude` binary: a PATH shim that prints the JSON
// envelope the CLI emits ({type, result, is_error}). Exercises the
// claude-code parse path without the real CLI installed.
    const shim = join(dir, "fake-claude.sh");
    const { writeFile, chmod } = await import("node:fs/promises");
    await writeFile(
      shim,
      '#!/bin/sh\nprintf \'%s\' \'{"type":"result","result":"shim says hi","is_error":false}\'\n'
    );
    await chmod(shim, 0o755);
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: shim,
        custom_args: [],
        prompt: "ignored",
      },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("shim says hi");
  });

  it("does not leak secret-looking env vars into the spawned harness", async () => {
    // Set a secret-looking var in the parent; the custom harness echoes it. The
    // scrubbed child env must not carry it (empty expansion).
    process.env.CP_TEST_LEAK_TOKEN = "super-secret-xyz";
    try {
      const r = await harnessBridgeTool.execute(
        {
          harness: "custom",
          custom_command: "sh",
          custom_args: ["-c", 'printf "TOKEN=[%s]" "$CP_TEST_LEAK_TOKEN"'],
          prompt: "",
        },
        ctx(),
      );
      expect(r.content).toContain("TOKEN=[]");
      expect(r.content).not.toContain("super-secret-xyz");
    } finally {
      delete process.env.CP_TEST_LEAK_TOKEN;
    }
  });

  it("keeps a secret-looking env var when config envKeep lists it", async () => {
    process.env.CP_TEST_KEEP_TOKEN = "kept-value-123";
    try {
      const r = await harnessBridgeTool.execute(
        {
          harness: "custom",
          custom_command: "sh",
          custom_args: ["-c", 'printf "TOKEN=[%s]" "$CP_TEST_KEEP_TOKEN"'],
          prompt: "",
        },
        { ...ctx(), config: { harnessBridge: { envKeep: ["CP_TEST_KEEP_TOKEN"] } } as never },
      );
      expect(r.content).toContain("TOKEN=[kept-value-123]");
    } finally {
      delete process.env.CP_TEST_KEEP_TOKEN;
    }
  });

  it("omits stderr from the model output on success but includes it on failure", async () => {
    // Success: stderr is harness log noise → not surfaced.
    const ok = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "sh",
        custom_args: ["-c", "echo noise >&2; echo answer; exit 0"],
        prompt: "",
      },
      ctx(),
    );
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain("answer");
    expect(ok.content).not.toContain("noise");

    // Failure: stderr is the safe diagnostic → included.
    const bad = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: "sh",
        custom_args: ["-c", "echo why >&2; exit 2"],
        prompt: "",
      },
      ctx(),
    );
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("why");
  });
});

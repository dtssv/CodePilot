// Tests for the harness_bridge tool: command construction, JSON output
// extraction, subprocess execution (echo harness), timeout, truncation,
// and error handling. Sandbox mode "off" throughout — no real harness CLIs
// are required (custom harnesses use /bin/sh builtins).

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { harnessBridgeTool, buildHarnessCommand, extractHarnessOutput, scrubChildEnv, isSecretEnvKey } from "../src/harnessBridge.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

const isWin = process.platform === "win32";

describe("buildHarnessCommand", () => {
  it("builds the claude-code one-shot command with a quoted prompt", () => {
    const r = buildHarnessCommand({
      harness: "claude-code",
      prompt: "fix the bug",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.command).toBe(isWin ? 'claude -p --output-format json "fix the bug"' : "claude -p --output-format json 'fix the bug'");
    }
  });

  it("builds the codex exec command", () => {
    const r = buildHarnessCommand({ harness: "codex", prompt: "add tests" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.command).toBe(isWin ? 'codex exec "add tests"' : "codex exec 'add tests'");
    }
  });

  it("shell-quotes prompts containing quotes and shell metacharacters", () => {
    const prompt = "it's got $HOME and `backticks`; rm -rf /";
    const r = buildHarnessCommand({
      harness: "codex",
      prompt,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      if (isWin) {
        expect(r.command).toBe(`codex exec "${prompt}"`);
      } else {
        // Single-quote style: no unquoted metacharacters survive.
        expect(r.command).toBe("codex exec 'it'\\''s got $HOME and `backticks`; rm -rf /'");
      }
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
      expect(r.command).toBe(isWin ? 'my-agent "--mode" "fast" "do the thing"' : "my-agent '--mode' 'fast' 'do the thing'");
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
    expect(extractHarnessOutput("claude-code", "plain text out")).toBe("plain text out");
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
    const out = scrubChildEnv({ OPENAI_API_KEY: "sk", OTHER_TOKEN: "t" }, { envKeep: ["OPENAI_API_KEY"] });
    expect(out.OPENAI_API_KEY).toBe("sk");
    expect(out.OTHER_TOKEN).toBeUndefined();
  });

  it("envScrub force-removes additional non-secret-looking keys", () => {
    const out = scrubChildEnv({ PATH: "/usr/bin", INTERNAL_URL: "http://x" }, { envScrub: ["INTERNAL_URL"] });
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
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** Write a Node script in the test workspace and return its `node <name>` command. */
  async function nodeScript(name: string, body: string): Promise<string> {
    await writeFile(join(dir, name), body, "utf-8");
    return `node ${name}`;
  }

  it("runs a custom echo harness and returns its stdout", async () => {
    const command = await nodeScript("echo.cjs", 'process.stdout.write("harness-says: " + process.argv.slice(2).join(" "));\n');
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: command,
        custom_args: [],
        prompt: "hello world",
      },
      ctx(),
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
    const command = await nodeScript("fail.cjs", 'console.error("oops"); process.exit(3);\n');
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: command,
        custom_args: [],
        prompt: "",
      },
      ctx(),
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
      ctx(),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/exit 127|not found|ENOENT|not recognized|\uFFFD/i);
  });

  it("enforces the timeout and kills the subprocess", async () => {
    const start = Date.now();
    const command = await nodeScript("hang.cjs", "setTimeout(() => {}, 60000);\n");
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: command,
        custom_args: [],
        prompt: "",
        timeout_ms: 500,
      },
      ctx(),
    );
    const elapsed = Date.now() - start;
    expect(r.isError).toBe(true);
    expect(r.content).toContain("timed out after 500ms");
    expect(elapsed).toBeLessThan(25_000);
  }, 30_000);

  it("spills oversized output to an artifact instead of dropping the tail", async () => {
    const command = await nodeScript("big.cjs", 'process.stdout.write("x".repeat(200000) + "\\n");\n');
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: command,
        custom_args: [],
        prompt: "",
      },
      ctx(),
    );
    expect(r.isError).toBeFalsy();
    expect(r.artifactRef).toBe("art_x");
    expect(r.content).toContain("chars omitted");
    expect(r.content).toContain("full output in artifact art_x");
    expect(r.content.length).toBeLessThan(10_000);
  }, 15_000);

  it("errors when custom_command is missing for a custom harness", async () => {
    const r = await harnessBridgeTool.execute({ harness: "custom", prompt: "hi" }, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toContain("custom_command");
  });

  it("reports an unknown harness as an error", async () => {
    const r = await harnessBridgeTool.execute({ harness: "wat" as never, prompt: "hi" }, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toContain("unknown harness");
  });

  it("extracts claude-code JSON envelopes end-to-end (fake claude CLI)", async () => {
    let shim: string;
    if (isWin) {
      await nodeScript("fake-claude.cjs", 'process.stdout.write(JSON.stringify({ type: "result", result: "shim says hi", is_error: false }));\n');
      shim = join(dir, "fake-claude.cmd");
      await writeFile(shim, '@node "%~dp0fake-claude.cjs" %*\r\n', "utf-8");
    } else {
      shim = join(dir, "fake-claude.sh");
      await writeFile(shim, '#!/bin/sh\nprintf \'%s\' \'{"type":"result","result":"shim says hi","is_error":false}\'\n');
      await chmod(shim, 0o755);
    }
    const r = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: shim,
        custom_args: [],
        prompt: "ignored",
      },
      ctx(),
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("shim says hi");
  });

  it("does not leak secret-looking env vars into the spawned harness", async () => {
    process.env.CP_TEST_LEAK_TOKEN = "super-secret-xyz";
    try {
      const command = await nodeScript(
        "envtok.cjs",
        'console.log("TOKEN=[" + (process.env.CP_TEST_LEAK_TOKEN ?? "") + "]");\nconsole.log("KEEP=[" + (process.env.CP_TEST_KEEP_TOKEN ?? "") + "]");\n',
      );
      const r = await harnessBridgeTool.execute(
        {
          harness: "custom",
          custom_command: command,
          custom_args: [],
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
      const command = await nodeScript("envtok2.cjs", 'console.log("KEEP=[" + (process.env.CP_TEST_KEEP_TOKEN ?? "") + "]");\n');
      const r = await harnessBridgeTool.execute(
        {
          harness: "custom",
          custom_command: command,
          custom_args: [],
          prompt: "",
        },
        {
          ...ctx(),
          config: {
            harnessBridge: { envKeep: ["CP_TEST_KEEP_TOKEN"] },
          } as never,
        },
      );
      expect(r.content).toContain("KEEP=[kept-value-123]");
    } finally {
      delete process.env.CP_TEST_KEEP_TOKEN;
    }
  });

  it("omits stderr from the model output on success but includes it on failure", async () => {
    const okCommand = await nodeScript("ok.cjs", 'console.error("noise"); console.log("answer");\n');
    const ok = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: okCommand,
        custom_args: [],
        prompt: "",
      },
      ctx(),
    );
    expect(ok.isError).toBeFalsy();
    expect(ok.content).toContain("answer");
    expect(ok.content).not.toContain("noise");

    const badCommand = await nodeScript("bad.cjs", 'console.error("why"); process.exit(2);\n');
    const bad = await harnessBridgeTool.execute(
      {
        harness: "custom",
        custom_command: badCommand,
        custom_args: [],
        prompt: "",
      },
      ctx(),
    );
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("why");
  });
});

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { handleGitCommitMessage } from "../src/server/handlers/git.js";
import type { ServerContext } from "../src/server/context.js";

vi.mock("../src/server/loadConfigSafe.js", () => ({
  loadConfigSafe: vi.fn(async () => ({
    provider: "openai",
    model: "deepseek-v4.1-flash",
    apiKey: "sk-test",
    baseURL: "https://commit.test/v1",
  })),
}));

function sse(payloads: unknown[]): Response {
  const body = `${payloads.map((payload) => `data: ${JSON.stringify(payload)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function ctxFor(cwd: string): ServerContext {
  return {
    initialized: true,
    defaultCwd: cwd,
    sessions: new Map(),
  } as unknown as ServerContext;
}

/** Node's recursive rm can EPERM on Windows git dirs that `rmdir` still removes. */
function removeTree(path: string): void {
  try {
    rmSync(path, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 40,
    });
  } catch (err) {
    if (process.platform !== "win32") throw err;
    execFileSync("cmd", ["/c", "rmdir", "/s", "/q", path]);
  }
}

describe("git/commit-message", () => {
  let root = "";

  afterEach(() => {
    vi.unstubAllGlobals();
    if (root) removeTree(root);
    root = "";
  });

  function repoWithChange(): string {
    root = mkdtempSync(join(tmpdir(), "cp-commit-msg-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "before\n", "utf8");
    execFileSync("git", ["add", "a.txt"], { cwd: root });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: root });
    writeFileSync(join(root, "a.txt"), "after\n", "utf8");
    return root;
  }

  it("keeps a visible commit message when the model also streams reasoning", async () => {
    const cwd = repoWithChange();
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (!String(url).includes("/chat/completions")) return new Response("unused", { status: 500 });
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return sse([
        {
          choices: [
            {
              delta: { reasoning_content: "The diff changes a.txt." },
              finish_reason: null,
            },
          ],
        },
        {
          choices: [{ delta: { content: "fix: update a.txt" }, finish_reason: "stop" }],
        },
      ]);
    });

    const result = await handleGitCommitMessage(ctxFor(cwd), { cwd });
    expect(result.message).toBe("fix: update a.txt");
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.max_tokens).toBe(8192);
  });

  it("retries once when the first stream ends with reasoning and no commit text", async () => {
    const cwd = repoWithChange();
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      if (!String(url).includes("/chat/completions")) return new Response("unused", { status: 500 });
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      if (bodies.length === 1) {
        return sse([
          {
            choices: [
              {
                delta: {
                  reasoning_content: "Still planning the subject line.",
                },
                finish_reason: "length",
              },
            ],
          },
        ]);
      }
      return sse([
        {
          choices: [
            {
              delta: { content: "chore: refresh a.txt" },
              finish_reason: "stop",
            },
          ],
        },
      ]);
    });

    const result = await handleGitCommitMessage(ctxFor(cwd), { cwd });
    expect(result.message).toBe("chore: refresh a.txt");
    expect(bodies.map((body) => body.max_tokens)).toEqual([8192, 16384]);
  });
});

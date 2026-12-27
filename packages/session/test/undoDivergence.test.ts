// Undo divergence guard: a file the USER (or another process) modified after
// the agent's turn must NOT be silently clobbered by /undo — the undo reverts
// the agent's changes, not the user's subsequent own work. Diverged files are
// skipped and reported, never overwritten.

import { describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@codepilot/session/session.js";

function fakeModel(path: string): Promise<{ server: Server; url: string }> {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      if (calls === 1) {
        const rc = {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "c0",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path }),
              },
            },
          ],
        };
        res.end(`${chunk(rc, null) + chunk({}, "tool_calls")}data: [DONE]\n\n`);
      } else if (calls === 2) {
        const tc = {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "c1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path, content: "agent\n" }),
              },
            },
          ],
        };
        res.end(`${chunk(tc, null) + chunk({}, "tool_calls")}data: [DONE]\n\n`);
      } else res.end(`${chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop")}data: [DONE]\n\n`);
    });
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({
        server,
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      }),
    ),
  );
}

function fakeConfig(url: string) {
  return {
    sandbox: { mode: "off" },
    permissionMode: "yolo",
    providers: {
      fake: {
        provider: "openai",
        baseURL: url,
        apiKey: "x",
        model: "fake",
        models: ["fake"],
      },
    },
  } as never;
}

async function inTempDir(fn: (dir: string, url: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(process.env.HOME ?? tmpdir(), "undo-div-"));
  const { server, url } = await fakeModel("keep.txt");
  try {
    await fn(dir, url);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("undo divergence guard", () => {
  it("does not clobber a file the user edited after the agent turn", async () => {
    await inTempDir(async (dir, url) => {
      writeFileSync(join(dir, "keep.txt"), "original\n");
      const s = await createSession({
        cwd: dir,
        model: "fake",
        config: fakeConfig(url),
      });
      await s.turns.prompt("overwrite keep.txt");
      expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("agent\n");
      // The user improves the file AFTER the turn — their own independent work.
      writeFileSync(join(dir, "keep.txt"), "user-edit\n");
      const result = await s.history.undo();
      // The user's edit survives; the file is reported as diverged, not restored.
      expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("user-edit\n");
      expect((result as { diverged?: string[] }).diverged).toContain("keep.txt");
      expect(result.restored).not.toContain("keep.txt");
      await s.lifecycle.dispose();
    });
  }, 30_000);

  it("still reverts files untouched since the turn (no false divergence)", async () => {
    await inTempDir(async (dir, url) => {
      writeFileSync(join(dir, "keep.txt"), "original\n");
      const s = await createSession({
        cwd: dir,
        model: "fake",
        config: fakeConfig(url),
      });
      await s.turns.prompt("overwrite keep.txt");
      expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("agent\n");
      // No user edit this time — the undo must revert exactly as before.
      const result = await s.history.undo();
      expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("original\n");
      expect(result.restored).toContain("keep.txt");
      expect(((result as { diverged?: string[] }).diverged ?? []).length).toBe(0);
      await s.lifecycle.dispose();
    });
  }, 30_000);

  it("redo does not clobber a file the user edited after the undo", async () => {
    await inTempDir(async (dir, url) => {
      writeFileSync(join(dir, "keep.txt"), "original\n");
      const s = await createSession({
        cwd: dir,
        model: "fake",
        config: fakeConfig(url),
      });
      await s.turns.prompt("overwrite keep.txt");
      await s.history.undo();
      expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("original\n");
      // The user edits AFTER the undo — redo must not destroy that work.
      writeFileSync(join(dir, "keep.txt"), "user-post-undo\n");
      const redo = await s.history.redo();
      expect(readFileSync(join(dir, "keep.txt"), "utf-8")).toBe("user-post-undo\n");
      expect((redo as { diverged?: string[] }).diverged).toContain("keep.txt");
      await s.lifecycle.dispose();
    });
  }, 30_000);
});

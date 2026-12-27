// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession, getSessionsDir } from "@codepilot/session/session.js";
import { getSessionTree } from "../src/sessionTree.js";

describe("session tree", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("links a fork child to its parent and marks the current branch", async () => {
    const workDir = mkdtempSync(join(process.env.HOME ?? tmpdir(), "work-"));
    dirs.push(workDir);
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(
      join(getSessionsDir(), "tree-parent.jsonl"),
      `${JSON.stringify({
        type: "message",
        id: "t1",
        role: "user",
        content: [{ type: "text", text: "root" }],
      })}\n`,
      "utf-8",
    );
    const parent = await createSession({
      cwd: workDir,
      sessionId: "tree-parent",
    });
    const child = await parent.history.fork();

    const tree = await getSessionTree(child.id);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.id).toBe("tree-parent");
    expect(tree[0]!.current).toBe(false);
    expect(tree[0]!.children.map((c) => c.id)).toEqual([child.id]);
    expect(tree[0]!.children[0]!.current).toBe(true);

    await child.lifecycle.dispose();
    await parent.lifecycle.dispose();
  });
});

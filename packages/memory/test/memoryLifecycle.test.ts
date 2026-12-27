import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { afterEach, describe, expect, it } from "vitest";
import { autoMemoryDir, writeAdHocMemoryNote, writeAutoMemoryNote } from "../src/autoMemory.ts";
import { FileMemorySink } from "../src/memory.ts";
import { recallRelevantMemories } from "../src/memoryRecall.ts";
import { listExpiredMemoryNotes, recordMemoryWrite } from "../src/memoryUsage.ts";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function selectorProvider(reply: string): ChatProvider {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(): AsyncIterable<StreamEvent> {
      yield { kind: "text_delta", messageId: "m1", text: reply };
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

describe("memory write dedup, expiry, and package-dir isolation", () => {
  let root: string | undefined;
  const cwd = "/repo/lifecycle";

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
    const leftovers = readdirSync(pkgRoot).filter((name) => /^[0-9a-f]{16}$/.test(name));
    expect(leftovers).toEqual([]);
  });

  it("keeps the default memory root under the isolated home, never the package dir", () => {
    const dir = autoMemoryDir(cwd);
    expect(dir.startsWith(join(homedir(), ".codepilot", "memory"))).toBe(true);
    expect(dir.startsWith(pkgRoot)).toBe(false);
  });

  it("collapses a repeated topic body and a repeated ad-hoc note", async () => {
    root = mkdtempSync(join(tmpdir(), "mem-dedup-"));
    const cfg = { enabled: true, rootDir: root };
    const first = await writeAutoMemoryNote(
      cwd,
      {
        category: "project",
        topic: "standards",
        summary: "use pnpm",
        body: "Always run tests with pnpm test.",
      },
      cfg,
    );
    const second = await writeAutoMemoryNote(
      cwd,
      {
        category: "project",
        topic: "standards",
        summary: "pnpm is required",
        body: "Always run tests with pnpm test.",
      },
      cfg,
    );
    expect(second).toBeTruthy();
    const topic = readFileSync(join(autoMemoryDir(cwd, root), "standards.md"), "utf-8");
    expect(topic.split("Always run tests with pnpm test.").length - 1).toBe(1);

    const noteA = await writeAdHocMemoryNote(
      cwd,
      {
        category: "project",
        topic: "knowledge",
        summary: "cache prefix",
        body: "Keep the static prefix byte-stable.",
      },
      cfg,
    );
    const noteB = await writeAdHocMemoryNote(
      cwd,
      {
        category: "project",
        topic: "knowledge",
        summary: "cache prefix",
        body: "Keep the static prefix byte-stable.",
      },
      cfg,
    );
    expect(noteB).toBe(noteA);
    const notes = readdirSync(join(autoMemoryDir(cwd, root), "notes")).filter((n) => n.endsWith(".md"));
    expect(notes).toHaveLength(1);
    expect(first).toBeTruthy();
  });

  it("does not append a duplicate MEMORY.md body", async () => {
    root = mkdtempSync(join(tmpdir(), "mem-sink-"));
    const sink = new FileMemorySink(cwd, {
      autoMemory: { enabled: true, rootDir: root },
    });
    await sink.write("project", "Indent", "Use two spaces.");
    await sink.write("project", "Indent", "Use two spaces.");
    const { projectMemoryPath } = await import("../src/memory.ts");
    const text = readFileSync(projectMemoryPath(cwd), "utf-8");
    expect(text.split("Use two spaces.").length - 1).toBe(1);
  });

  it("lists expired notes and skips them on recall", async () => {
    root = mkdtempSync(join(tmpdir(), "mem-expiry-"));
    const dir = autoMemoryDir(cwd, root);
    mkdirSync(dir, { recursive: true });
    const topic = join(dir, "testing.md");
    writeFileSync(topic, "- [project] tests via pnpm test\n", "utf-8");
    await recordMemoryWrite(dir, topic, "2020-01-01");
    const expired = await listExpiredMemoryNotes(cwd, {
      enabled: true,
      rootDir: root,
      maxUnusedDays: 30,
    });
    expect(expired.some((n) => n.path === topic)).toBe(true);
    expect(existsSync(join(dir, ".expiry.json"))).toBe(true);
    const block = await recallRelevantMemories({
      provider: selectorProvider("[]"),
      cwd,
      query: "pnpm test",
      rootDir: root,
      maxUnusedDays: 30,
    });
    expect(block).toBeNull();
    const kept = await recallRelevantMemories({
      provider: selectorProvider("[]"),
      cwd,
      query: "pnpm test",
      rootDir: root,
      maxUnusedDays: 0,
    });
    expect(kept).toContain("pnpm test");
  });
});

describe("local recall accuracy", () => {
  it("scores precision and false-recall on a fixed corpus using the deterministic local path", async () => {
    const root = mkdtempSync(join(tmpdir(), "mem-eval-"));
    const cwd = "/repo/eval";
    try {
      const dir = autoMemoryDir(cwd, root);
      mkdirSync(dir, { recursive: true });
      const files: Record<string, string> = {
        "testing.md": "- [project] run tests with pnpm test",
        "style.md": "- [project] 2-space indent",
        "deploy.md": "- [project] ship via CI pipeline",
        "api.md": "- [project] REST under /v1",
        "db.md": "- [project] postgres migrations",
        "overview.md": "- [project] a web app",
      };
      for (const [name, body] of Object.entries(files)) {
        writeFileSync(join(dir, name), body, "utf-8");
      }
      const cases: Array<{
        query: string;
        expectHit?: string;
        expectMiss: string[];
      }> = [
        {
          query: "run tests with pnpm",
          expectHit: "pnpm test",
          expectMiss: ["postgres", "2-space", "ship via CI", "a web app"],
        },
        {
          query: "database migrations",
          expectHit: "postgres",
          expectMiss: ["pnpm test", "2-space", "ship via CI"],
        },
        {
          query: "completely unrelated astronomy",
          expectMiss: ["pnpm test", "postgres", "indent"],
        },
      ];
      let hits = 0;
      let falseHits = 0;
      let selectorCalls = 0;
      const unusedSelector = selectorProvider("[]");
      const provider = {
        ...unusedSelector,
        // biome-ignore lint/correctness/useYield: assertion provider must fail if called
        async *stream() {
          selectorCalls += 1;
          throw new Error("deterministic local path must not invoke the selector model");
        },
      };
      for (const c of cases) {
        // recallMax >= corpus size keeps production on the deterministic
        // candidateOverlapsQuery path instead of feeding a fake model the answer.
        const block = await recallRelevantMemories({
          provider,
          cwd,
          query: c.query,
          rootDir: root,
          recallMax: 10,
        });
        if (c.expectHit) {
          expect(block).toContain(c.expectHit);
          hits++;
        } else {
          expect(block).toBeNull();
        }
        for (const miss of c.expectMiss) {
          if (block?.includes(miss)) falseHits++;
        }
      }
      expect(selectorCalls).toBe(0);
      expect(hits).toBe(2);
      expect(falseHits).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

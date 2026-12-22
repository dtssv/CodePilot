// Tests for the upgraded file tools: read_file line numbers + binary
// detection, edit_file multi-edit transactionality, write_file guards.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileTool } from "@codepilot/tools/read_file.js";
import { readArtifactTool } from "@codepilot/tools/read_artifact.js";
import { editFileTool } from "@codepilot/tools/edit_file.js";
import { writeFileTool } from "@codepilot/tools/write_file.js";
import { sniffImageMediaType } from "@codepilot/tools/read_image.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

let dir: string;

function ctx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: dir,
    artifact: async () => "art_deadbeef",
    readArtifact: async () => "",
    ...overrides,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cptools-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("read_file", () => {
  it("renders cat -n style line numbers", async () => {
    await writeFile(join(dir, "a.txt"), "hello\nworld\n");
    const r = await readFileTool.execute({ path: "a.txt" }, ctx());
    expect(r.content).toContain("(2 lines");
    expect(r.content).toContain("1\thello");
    expect(r.content).toContain("2\tworld");
  });

  it("windows into files with startLine/maxLines", async () => {
    await writeFile(join(dir, "b.txt"), "l1\nl2\nl3\nl4\n");
    const r = await readFileTool.execute({ path: "b.txt", startLine: 1, maxLines: 2 }, ctx());
    expect(r.content).toContain("showing lines 2-3");
    expect(r.content).toContain("2\tl2");
    expect(r.content).not.toContain("l1\t");
  });

  it("negative startLine reads a tail window", async () => {
    await writeFile(join(dir, "tail.txt"), "l1\nl2\nl3\nl4\nl5\n");
    const r = await readFileTool.execute({ path: "tail.txt", startLine: -2, maxLines: 10 }, ctx());
    expect(r.content).toContain("4\tl4");
    expect(r.content).toContain("5\tl5");
    expect(r.content).not.toContain("1\tl1");
  });

  it("detects binary files and refuses to dump them", async () => {
    await writeFile(join(dir, "bin.dat"), Buffer.from([0x50, 0x4b, 0x00, 0x00, 0x01]));
    const r = await readFileTool.execute({ path: "bin.dat" }, ctx());
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/binary file/);
  });

  it("reports empty files", async () => {
    await writeFile(join(dir, "empty.txt"), "");
    const r = await readFileTool.execute({ path: "empty.txt" }, ctx());
    expect(r.content).toMatch(/empty file/);
  });

  it("truncates very long lines inline", async () => {
    await writeFile(join(dir, "long.txt"), "x".repeat(5000) + "\n");
    const r = await readFileTool.execute({ path: "long.txt" }, ctx());
    expect(r.content).toContain("chars truncated");
    expect(r.content.length).toBeLessThan(4000);
  });

  it("refuses a file over the read-size limit before buffering it", async () => {
    await writeFile(join(dir, "big.txt"), "x".repeat(2000) + "\n");
    // A tiny configured limit → the file is over it and refused.
    const r = await readFileTool.execute(
      { path: "big.txt" },
      ctx({ config: { maxReadBytes: 500 } as never }),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/file too large/);
    expect(r.content).toMatch(/maxReadBytes/);
  });

  it("a line window does not bypass the read-size limit", async () => {
    await writeFile(join(dir, "big2.txt"), "a\nb\nc\nd\n".repeat(500));
    const r = await readFileTool.execute(
      { path: "big2.txt", startLine: 0, maxLines: 1 },
      ctx({ config: { maxReadBytes: 100 } as never }),
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/file too large/);
  });

  it("reads a file under the limit normally", async () => {
    await writeFile(join(dir, "ok.txt"), "line1\nline2\n");
    const r = await readFileTool.execute(
      { path: "ok.txt" },
      ctx({ config: { maxReadBytes: 1_000_000 } as never }),
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain("line1");
  });

  it("sandbox guard blocks writes outside cwd (write_file) and reads of secrets", async () => {
    const sandboxed = ctx({ sandbox: resolveSandbox({ mode: "workspace-write" }, dir) });
    const w = await writeFileTool.execute({ path: "/etc/cptest-evil", content: "x" }, sandboxed);
    expect(w.isError).toBe(true);
    expect(w.content).toMatch(/sandbox/);
    const r = await readFileTool.execute(
      { path: join(process.env.HOME ?? "~", ".ssh", "id_rsa") },
      sandboxed
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/sensitive path/);
  });
});

describe("read_artifact byte budget", () => {
  it("caps oversized artifact output under the inline byte budget", async () => {
    // Many short lines so per-line clamp does not hide the byte budget.
    const lines = Array.from({ length: 4000 }, (_, i) => `row-${i} ${"pad".repeat(20)}`);
    const artifacts = new Map<string, string>([["art_big", lines.join("\n")]]);
    const r = await readArtifactTool.execute(
      { ref: "art_big" },
      {
        cwd: dir,
        artifact: async () => "art_x",
        readArtifact: async (ref) => artifacts.get(ref) ?? "",
      },
    );
    expect(r.isError).toBeFalsy();
    expect(Buffer.byteLength(r.content, "utf-8")).toBeLessThan(60 * 1024);
    expect(r.content).toMatch(/truncated at .* bytes/);
  });

  it("wraps a single pathological line into pageable visual lines", async () => {
    const huge = "中".repeat(40_000);
    const artifacts = new Map<string, string>([["art_line", huge]]);
    const run = (startLine?: number) =>
      readArtifactTool.execute(
        startLine === undefined ? { ref: "art_line" } : { ref: "art_line", startLine },
        {
          cwd: dir,
          artifact: async () => "art_x",
          readArtifact: async (ref) => artifacts.get(ref) ?? "",
        },
      );
    const first = await run();
    expect(first.isError).toBeFalsy();
    // Wide lines wrap instead of truncating: the byte budget caps the page
    // and the continuation marker names the next visual-line offset.
    const m = first.content.match(/truncated at \d+ bytes; next startLine=(\d+)/);
    expect(m).toBeTruthy();
    // Paging far enough reaches every byte — the wrap boundary costs no content.
    let seen = (first.content.match(/中/g) ?? []).length;
    let next = Number(m![1]);
    for (let pages = 0; pages < 8; pages++) {
      const page = await run(next);
      expect(page.isError).toBeFalsy();
      seen += (page.content.match(/中/g) ?? []).length;
      const cont = page.content.match(/next startLine=(\d+)/);
      if (!cont) break;
      next = Number(cont[1]);
    }
    expect(seen).toBe(40_000);
  });
});

describe("sniffImageMediaType", () => {
  it("detects PNG magic bytes", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    expect(sniffImageMediaType(png)).toBe("image/png");
  });

  it("returns null for non-images", () => {
    expect(sniffImageMediaType(Buffer.from("hello"))).toBeNull();
  });
});

describe("edit_file multi-edit", () => {
  it("applies several edits atomically", async () => {
    await writeFile(join(dir, "m.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");
    const r = await editFileTool.execute(
      {
        path: "m.ts",
        edits: [
          { search: "const a = 1;", replace: "const a = 10;" },
          { search: "const c = 3;", replace: "const c = 30;" },
        ],
      },
      ctx()
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/applied 2 edit\(s\)/);
    const after = await readFile(join(dir, "m.ts"), "utf-8");
    expect(after).toContain("const a = 10;");
    expect(after).toContain("const b = 2;");
    expect(after).toContain("const c = 30;");
  });

  it("rolls back everything when one edit fails", async () => {
    const original = "const a = 1;\nconst b = 2;\n";
    await writeFile(join(dir, "t.ts"), original);
    const r = await editFileTool.execute(
      {
        path: "t.ts",
        edits: [
          { search: "const a = 1;", replace: "const a = 99;" },
          { search: "DOES NOT EXIST", replace: "x" },
        ],
      },
      ctx()
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/edit #2/);
    expect(r.content).toMatch(/No changes were written/);
    expect(await readFile(join(dir, "t.ts"), "utf-8")).toBe(original);
  });

  it("single-edit mode still works (back-compat)", async () => {
    await writeFile(join(dir, "s.ts"), "foo\nbar\n");
    const r = await editFileTool.execute({ path: "s.ts", search: "bar", replace: "baz" }, ctx());
    expect(r.isError).toBeFalsy();
    expect(await readFile(join(dir, "s.ts"), "utf-8")).toContain("baz");
  });

  it("reports line-count delta", async () => {
    await writeFile(join(dir, "d.ts"), "a\nb\n");
    const r = await editFileTool.execute(
      { path: "d.ts", search: "b", replace: "b\nc\nd" },
      ctx()
    );
    expect(r.content).toMatch(/\+2 lines/);
  });

  it("sandbox blocks edits outside the workspace", async () => {
    const sandboxed = ctx({ sandbox: resolveSandbox({ mode: "workspace-write" }, dir) });
    const r = await editFileTool.execute(
      { path: "/etc/hosts", search: "127.0.0.1", replace: "0.0.0.0" },
      sandboxed
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/sandbox/);
  });
});

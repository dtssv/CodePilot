import { describe, it, expect } from "vitest";
import { normalizeInputPath, parseReference, looksLikeWorkspacePath } from "../src/paths.js";

describe("parseReference", () => {
  it("splits a path with a line anchor (grep's file:line form)", () => {
    expect(parseReference("src/foo.ts:42")).toEqual({
      path: "src/foo.ts",
      line: 42,
    });
  });

  it("splits a path with line:column", () => {
    expect(parseReference("src/foo.ts:42:7")).toEqual({
      path: "src/foo.ts",
      line: 42,
      column: 7,
    });
  });

  it("strips the anchor from a bare filename with an extension", () => {
    expect(parseReference("foo.ts:42")).toEqual({ path: "foo.ts", line: 42 });
  });

  it("leaves a path with no anchor untouched", () => {
    expect(parseReference("src/foo.ts")).toEqual({ path: "src/foo.ts" });
    expect(parseReference("src/dir")).toEqual({ path: "src/dir" });
  });

  it("does not mis-split a non-path host:port", () => {
    expect(parseReference("localhost:8080")).toEqual({
      path: "localhost:8080",
    });
  });

  it("does not mis-split a bare line:col with no path head", () => {
    expect(parseReference("12:34")).toEqual({ path: "12:34" });
  });

  it("ignores a non-positive or absurd line number as an anchor-less path", () => {
    // `:0` is not a valid 1-based line → head still path-like, line dropped.
    expect(parseReference("foo.ts:0")).toEqual({ path: "foo.ts" });
  });

  it("trims surrounding whitespace", () => {
    expect(parseReference("  src/foo.ts:42  ")).toEqual({
      path: "src/foo.ts",
      line: 42,
    });
  });

  it("splits a comma-separated line list", () => {
    expect(parseReference("packages/core/src/config/modelReasoning.ts:4,19")).toEqual({
      path: "packages/core/src/config/modelReasoning.ts",
      line: 4,
      endLine: 19,
    });
  });

  it("splits a hyphen line range", () => {
    expect(parseReference("src/foo.ts:4-19")).toEqual({
      path: "src/foo.ts",
      line: 4,
      endLine: 19,
    });
    expect(parseReference("src/foo.ts:4-19,42")).toEqual({
      path: "src/foo.ts",
      line: 4,
      endLine: 42,
    });
  });

  it("keeps a name ending in digits when it has no extension", () => {
    // `logs/report-2024` must not become `logs/report` + line 2024.
    expect(parseReference("logs/report-2024")).toEqual({
      path: "logs/report-2024",
    });
    expect(parseReference("logs/report:2024,2025")).toEqual({
      path: "logs/report:2024,2025",
    });
  });
});

describe("looksLikeWorkspacePath", () => {
  it("accepts a relative path with an extension", () => {
    expect(looksLikeWorkspacePath("src/foo.ts")).toBe(true);
  });

  it("accepts grep's file:line output (bare and with dir)", () => {
    expect(looksLikeWorkspacePath("src/foo.ts:42")).toBe(true);
    expect(looksLikeWorkspacePath("foo.ts:42")).toBe(true);
  });

  it("accepts a bare filename with an extension", () => {
    expect(looksLikeWorkspacePath("README.md")).toBe(true);
  });

  it("rejects urls and schemes", () => {
    expect(looksLikeWorkspacePath("https://example.com")).toBe(false);
    expect(looksLikeWorkspacePath("mailto:a@b.com")).toBe(false);
  });

  it("rejects flags, whitespace, and non-path tokens", () => {
    expect(looksLikeWorkspacePath("--force")).toBe(false);
    expect(looksLikeWorkspacePath("hello world")).toBe(false);
    expect(looksLikeWorkspacePath("localhost:8080")).toBe(false);
  });
});

describe("normalizeInputPath", () => {
  const win = { platform: "win32" as const, homedir: "C:\\Users\\u" };
  const posix = { platform: "linux" as const, homedir: "/home/u" };

  it("translates git-bash drive paths on Windows only", () => {
    expect(normalizeInputPath("/d/workspace/CodePilot/x.ts", win)).toBe("D:\\workspace\\CodePilot\\x.ts");
    expect(normalizeInputPath("/c/Users/u/notes.md", win)).toBe("C:\\Users\\u\\notes.md");
    expect(normalizeInputPath("/d", win)).toBe("D:");
    expect(normalizeInputPath("/d/workspace/x.ts", posix)).toBe("/d/workspace/x.ts");
  });

  it("does not mangle genuine posix paths or current-drive rooted paths", () => {
    expect(normalizeInputPath("/usr/bin/node", win)).toBe("/usr/bin/node");
    expect(normalizeInputPath("/tmp/x.ts", win)).toBe("/tmp/x.ts");
    expect(normalizeInputPath("/u", win)).toBe("U:");
  });

  it("expands a leading tilde to the home directory", () => {
    expect(normalizeInputPath("~", posix)).toBe("/home/u");
    expect(normalizeInputPath("~/notes.md", posix)).toBe("/home/u/notes.md");
    expect(normalizeInputPath("~/notes.md", win)).toBe("C:\\Users\\u\\notes.md");
    expect(normalizeInputPath("src/~/x.ts", posix)).toBe("src/~/x.ts");
  });

  it("leaves ordinary relative and absolute paths untouched", () => {
    expect(normalizeInputPath("src/foo.ts", win)).toBe("src/foo.ts");
    expect(normalizeInputPath("D:\\workspace\\x.ts", win)).toBe("D:\\workspace\\x.ts");
    expect(normalizeInputPath("generated-images/a.png", posix)).toBe("generated-images/a.png");
  });
});

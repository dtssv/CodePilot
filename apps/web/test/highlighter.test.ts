import { describe, expect, it } from "vitest";

import { highlightCode, langFromPath, resolveLang } from "../src/state/highlighter.js";

describe("highlighter", () => {
  it("resolves fence aliases and file extensions", () => {
    expect(resolveLang("js")).toBe("javascript");
    expect(resolveLang("sh")).toBe("bash");
    expect(resolveLang(" DESIGN ")).toBeNull();
    expect(resolveLang(undefined)).toBeNull();
    expect(langFromPath("src/app.tsx")).toBe("tsx");
    expect(langFromPath("README.md")).toBe("markdown");
    expect(langFromPath("Makefile")).toBeUndefined();
  });

  it("loads grammars on demand and highlights under both themes", async () => {
    const ts = await highlightCode("const answer: number = 42;", "ts");
    expect(ts).toContain("--shiki-dark");
    expect(ts).toContain("answer");

    const python = await highlightCode("def greeting():\n    return 'hi'", "py");
    expect(python).toContain("--shiki-dark");
    expect(python).toContain("greeting");
  }, 20_000);

  it("supports concurrent first-use language loads", async () => {
    const [js, py, rs] = await Promise.all([
      highlightCode("let x = 1;", "js"),
      highlightCode("x = 1", "python"),
      highlightCode("fn main() {}", "rust"),
    ]);
    expect(js).not.toBeNull();
    expect(py).not.toBeNull();
    expect(rs).not.toBeNull();
  }, 20_000);

  it("returns null for unsupported languages", async () => {
    expect(await highlightCode("plain text", "not-a-language")).toBeNull();
  });
});

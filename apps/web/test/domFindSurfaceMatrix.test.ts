// Branch-matrix tests for in-page text search and surface/theme detection.

import { describe, it, expect, afterEach, vi } from "vitest";
import { escapeRegExp, findInText } from "../src/state/domFind.js";
import { detectSystemTheme, initialThemePreference } from "../src/surface.js";

afterEach(() => vi.unstubAllGlobals());

describe("findInText branch matrix", () => {
  it("empty query yields no hits without touching the text", () => {
    expect(findInText("hello world", "")).toEqual([]);
  });

  it("finds all occurrences case-insensitively by default", () => {
    const hits = findInText("Foo bar FOO baz foo", "foo");
    expect(hits).toEqual([
      { start: 0, end: 3 },
      { start: 8, end: 11 },
      { start: 16, end: 19 },
    ]);
  });

  it("case-sensitive mode respects casing exactly", () => {
    const hits = findInText("Foo foo", "foo", { caseSensitive: true });
    expect(hits).toEqual([{ start: 4, end: 7 }]);
  });

  it("regex metacharacters in the query are literal, not patterns", () => {
    expect(escapeRegExp("a.b*c")).toBe("a\\.b\\*c");
    const hits = findInText("price is a.b*c here", "a.b*c");
    expect(hits).toEqual([{ start: 9, end: 14 }]);
    expect(findInText("aaa", "a+")).toEqual([]);
  });

  it("no matches yields an empty array", () => {
    expect(findInText("nothing here", "zzz")).toEqual([]);
  });
});

describe("detectSystemTheme branch matrix", () => {
  it("explicit hostTheme wins over every other signal", () => {
    expect(detectSystemTheme("vscode", "light")).toBe("light");
    expect(detectSystemTheme(null, "dark")).toBe("dark");
  });

  it("vscode host reads the workbench class list", () => {
    vi.stubGlobal("document", {
      body: { classList: { contains: (c: string) => c === "vscode-light" } },
    });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    expect(detectSystemTheme("vscode")).toBe("light");
  });

  it("vscode dark and high-contrast classes map dark", () => {
    vi.stubGlobal("document", {
      body: { classList: { contains: (c: string) => c === "vscode-dark" } },
    });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    expect(detectSystemTheme("vscode")).toBe("dark");
  });

  it("host preset theme applies for embedded hosts", () => {
    vi.stubGlobal("document", { body: { classList: { contains: () => false } } });
    vi.stubGlobal("window", {
      __codepilotHost: { theme: "light" },
      matchMedia: () => ({ matches: false }),
    });
    expect(detectSystemTheme("idea")).toBe("light");
  });

  it("falls back to the OS media query, and to dark when even that throws", () => {
    vi.stubGlobal("document", { body: { classList: { contains: () => false } } });
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    expect(detectSystemTheme(null)).toBe("light");
    vi.stubGlobal("window", {
      matchMedia: () => {
        throw new Error("no media");
      },
    });
    expect(detectSystemTheme(null)).toBe("dark");
  });
});

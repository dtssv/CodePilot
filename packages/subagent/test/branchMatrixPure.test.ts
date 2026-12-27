// Branch-matrix tests for small pure-logic modules whose line coverage was
// high but branch coverage low — half-tested ternaries and guard arms.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactApiKey, clampContextWindow } from "@codepilot/providers/providerRedact.js";
import { serperSearch } from "@codepilot/tools/web_search/providers/serper.js";
import { lsTool } from "@codepilot/tools/ls.js";
import { buildForkPrefix } from "../src/forkSeed.js";

describe("redactApiKey / clampContextWindow branch matrix", () => {
  it("undefined and blank keys redact to absent", () => {
    expect(redactApiKey(undefined)).toEqual({ hasApiKey: false });
    expect(redactApiKey("   ")).toEqual({ hasApiKey: false });
  });
  it("short keys mask fully, long keys expose only the last four", () => {
    expect(redactApiKey("abc")).toEqual({
      hasApiKey: true,
      apiKeyHint: "****",
    });
    expect(redactApiKey("sk-1234567890")).toEqual({
      hasApiKey: true,
      apiKeyHint: "7890",
    });
  });
  it("clamp handles non-finite, sub-one, and over-ceiling values", () => {
    expect(clampContextWindow(Number.NaN, 200_000)).toBe(200_000);
    expect(clampContextWindow(0, 200_000)).toBe(200_000);
    expect(clampContextWindow(500_000, 200_000)).toBe(200_000);
    expect(clampContextWindow(100_000, 200_000)).toBe(100_000);
    expect(clampContextWindow(150_000.9, 200_000.7)).toBe(150_000);
  });
});

describe("serperSearch branch matrix", () => {
  const locale = { language: "en", region: "us", freshness: "day" as const };
  const ctx = {} as never;
  afterEach(() => vi.unstubAllGlobals());

  it("throws without an API key before any network work", async () => {
    await expect(serperSearch("q", 5, {}, locale, new AbortController().signal, ctx)).rejects.toThrow("missing API key");
  });

  it("builds the body with locale fields and maps organic hits with defaults", async () => {
    let captured: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      captured = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          organic: [{ title: "T", link: "https://x", snippet: "S" }, {}],
        }),
      } as Response;
    });
    const hits = await serperSearch("query", 25, { apiKey: "k", endpoint: "https://ep" }, locale, new AbortController().signal, ctx);
    expect(captured.num).toBe(20);
    expect(captured.hl).toBe("en");
    expect(captured.gl).toBe("us");
    expect(typeof captured.tbs).toBe("string");
    expect(hits[0]).toEqual({ title: "T", url: "https://x", snippet: "S" });
    expect(hits[1]).toEqual({ title: "", url: "", snippet: "" });
  });

  it("omits locale fields when unset and throws on HTTP failure", async () => {
    let captured: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      captured = JSON.parse(init.body);
      return { ok: false, status: 403 } as Response;
    });
    await expect(
      serperSearch("q", 5, { apiKey: "k" }, { language: undefined, region: undefined, freshness: undefined }, new AbortController().signal, ctx),
    ).rejects.toThrow("HTTP 403");
    expect(captured.hl).toBeUndefined();
    expect(captured.gl).toBeUndefined();
    expect(captured.tbs).toBeUndefined();
  });

  it("missing organic array yields zero hits", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({}) }) as Response);
    const hits = await serperSearch("q", 5, { apiKey: "k" }, locale, new AbortController().signal, ctx);
    expect(hits).toEqual([]);
  });
});

describe("lsTool branch matrix", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), "cpls-"));
    dirs.push(dir);
    return dir;
  }
  const ctx = (cwd: string) => ({ cwd, sessionId: "s", signal: new AbortController().signal }) as never;

  it("sorts directories before files, hides dotfiles by default, marks types", async () => {
    const dir = await setup();
    await mkdir(join(dir, "zdir"));
    await writeFile(join(dir, "afile.txt"), "x");
    await writeFile(join(dir, ".hidden"), "x");
    await symlink(join(dir, "afile.txt"), join(dir, "alink"));
    const out = await lsTool.execute({ path: dir }, ctx(dir));
    expect(out.isError).toBeFalsy();
    const lines = (out.content as string).split("\n");
    expect(lines[0]).toBe("d zdir/");
    expect(lines.some((l) => l === "- afile.txt")).toBe(true);
    expect(lines.some((l) => l.startsWith("l alink@"))).toBe(true);
    expect(lines.some((l) => l.includes(".hidden"))).toBe(false);
    const shown = await lsTool.execute({ path: dir, showHidden: true }, ctx(dir));
    expect(shown.content as string).toContain(".hidden");
  });

  it("truncates at maxEntries with a note and reports unreadable dirs", async () => {
    const dir = await setup();
    for (let i = 0; i < 5; i++) await writeFile(join(dir, `f${i}`), "x");
    const out = await lsTool.execute({ path: dir, maxEntries: 2 }, ctx(dir));
    expect(out.content as string).toContain("[truncated at 2 entries; 3 more not shown]");
    const bad = await lsTool.execute({ path: join(dir, "nope") }, ctx(dir));
    expect(bad.isError).toBe(true);
    expect(bad.content as string).toContain("cannot read");
  });

  it("empty directory renders the empty marker", async () => {
    const dir = await setup();
    const out = await lsTool.execute({ path: dir }, ctx(dir));
    expect((out.content as string).trim()).toBe("(empty)");
  });
});

describe("buildForkPrefix branch matrix", () => {
  const evt = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      type: "message" as const,
      id: `m${i}`,
      role: "user" as const,
      content: [{ type: "text" as const, text: `event ${i}` }],
    }));

  it("undefined or empty parent events yield no prefix", () => {
    expect(buildForkPrefix(undefined, undefined)).toEqual([]);
    expect(buildForkPrefix(() => [], undefined)).toEqual([]);
  });

  it("non-empty history yields the context marker first, then trimmed events", () => {
    const prefix = buildForkPrefix(() => evt(3), undefined);
    expect(prefix.length).toBe(4);
    expect((prefix[0].content[0] as { text: string }).text).toContain("inherited");
    expect(prefix[1].id).toBe("m0");
  });
});

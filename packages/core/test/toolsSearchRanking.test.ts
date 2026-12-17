// tools.search ranking: exact/prefix/token/substring ordering, deterministic
// tie-breaks, and multi-term behavior for deferred-tool discovery.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import { rankToolSearchDocuments } from "@codepilot/tools/toolSearch.js";
import { ToolRegistry, type ToolDef, type ToolContext } from "@codepilot/toolkernel/types.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

function deferredTool(name: string, description: string): ToolDef {
  return {
    name,
    description,
    inputSchema: z.object({}).passthrough(),
    permission: "read",
    async execute() {
      return { content: name };
    },
  };
}

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox({ mode: "workspace-write", fallback: "allow-unsandboxed" }, cwd),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
    agentMode: "agent",
  } as ToolContext;
}

async function search(reg: ToolRegistry, query: string): Promise<string[]> {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "sr-"));
  try {
    const cm = makeCodeModeTool(() => reg);
    const r = await cm.execute({ code: `return await tools.search(${JSON.stringify(query)});` }, makeCtx(dir));
    expect(r.isError).toBeFalsy();
    return r.content
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2).split(":")[0]!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function registryOf(tools: ToolDef[]): ToolRegistry {
  const reg = new ToolRegistry();
  for (const t of tools) reg.register(t);
  return reg;
}

describe("tools.search ranking", () => {
  it("exact name match beats prefix, prefix beats substring", async () => {
    const reg = registryOf([
      deferredTool("readers_digest", "misc reading material"),
      deferredTool("read", "exact match tool"),
      deferredTool("read_file", "reads files"),
    ]);
    const out = await search(reg, "read");
    expect(out[0]).toBe("read");
    expect(out.indexOf("read_file")).toBeLessThan(out.indexOf("readers_digest"));
  });

  it("token match outranks non-token substring", async () => {
    const reg = registryOf([
      deferredTool("dreadnought", "has read as substring but not as a token"),
      deferredTool("read_file", "token read"),
    ]);
    const out = await search(reg, "read");
    expect(out[0]).toBe("read_file");
  });

  it("camelCase humps are matchable tokens", async () => {
    const reg = registryOf([
      deferredTool("docReader", "reads docs"),
      deferredTool("xylophone", "unrelated instrument"),
    ]);
    const out = await search(reg, "reader");
    expect(out).toContain("docReader");
    expect(out).not.toContain("xylophone");
  });

  it("multi-term queries rank tools matching more terms higher", async () => {
    const reg = registryOf([
      deferredTool("read_file", "reads files from disk"),
      deferredTool("read_image", "reads images"),
      deferredTool("write_file", "writes files"),
    ]);
    const out = await search(reg, "read file");
    expect(out[0]).toBe("read_file");
  });

  it("ties break deterministically by name", async () => {
    const reg = registryOf([
      deferredTool("zeta_tool", "alpha description word"),
      deferredTool("alpha_tool", "alpha description word"),
    ]);
    const first = await search(reg, "alpha");
    const second = await search(reg, "alpha");
    expect(first).toEqual(second);
    expect(first[0]).toBe("alpha_tool");
  });

  it("empty result when nothing matches", async () => {
    const reg = registryOf([deferredTool("read_file", "reads files")]);
    const out = await search(reg, "zzzzzz");
    expect(out).toEqual([]);
  });
  it("length normalization keeps an exact concise description ahead of a padded one", () => {
    const ranked = rankToolSearchDocuments(
      [
        {
          name: "zz_verbose",
          description:
            "search plus a long padded explanation about unrelated integrations formatting examples edge cases and operational detail",
        },
        { name: "aa_concise", description: "search" },
      ],
      "search",
    );
    expect(ranked.map((d) => d.name)).toEqual(["aa_concise", "zz_verbose"]);
  });

});

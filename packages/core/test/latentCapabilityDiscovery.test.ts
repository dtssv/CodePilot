// Latent-capability discovery (2026-12-10 incident closure): a model whose
// session lacks image_gen searched tools, found nothing, concluded the
// product had no image capability, and improvised — reading keys out of
// ~/.codepilot/config.json and hand-rolling API calls. These tests pin the
// sanctioned channel: tools.search surfaces not-enabled capabilities with
// enablement guidance, tools.describe answers them (schema included), and
// tools.call refuses them with the same guidance.

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { makeCodeModeTool } from "@codepilot/subagent/code_mode.js";
import { imageGenTool } from "@codepilot/tools/image_gen.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";

function realTmpdir(): string {
  return realpathSync(tmpdir());
}

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    signal: undefined,
    sandbox: resolveSandbox(
      { mode: "workspace-write", fallback: "allow-unsandboxed" },
      cwd,
    ),
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
  } as ToolContext;
}

function setup() {
  const dir = mkdtempSync(join(realTmpdir(), "cm-latent-"));
  const registry = new ToolRegistry();
  const tool = makeCodeModeTool(() => registry);
  return { dir, registry, tool, ctx: makeCtx(dir) };
}

describe("latent capability discovery", () => {
  it("tools.search for image generation reports image_gen as existing but NOT enabled", async () => {
    const { dir, tool, ctx } = setup();
    const r = await tool.execute(
      { code: 'return await tools.search("generate image");' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("image_gen");
    expect(r.content).toContain("NOT ENABLED");
    expect(r.content).toMatch(/config\.imageGen/);
    expect(r.content).toMatch(/never read keys out of config files/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("a bare tools.search listing includes the not-enabled section (discovery)", async () => {
    const { dir, tool, ctx } = setup();
    const r = await tool.execute({ code: "return await tools.search();" }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("NOT enabled in this session");
    expect(r.content).toContain("image_gen");
    expect(r.content).toContain("video_gen");
    rmSync(dir, { recursive: true, force: true });
  });

  it("an unrelated query does not surface latent entries", async () => {
    const { dir, registry, tool, ctx } = setup();
    registry.register({
      name: "fake_deferred",
      description: "echoes its input",
      inputSchema: z.object({ x: z.string() }),
      permission: "read" as const,
      async execute() {
        return { content: "ok" };
      },
    });
    const r = await tool.execute(
      { code: 'return await tools.search("echoes input");' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("fake_deferred");
    expect(r.content).not.toContain("NOT ENABLED");
    rmSync(dir, { recursive: true, force: true });
  });

  it("image_gen drops out of the latent section once actually registered", async () => {
    const { dir, registry, tool, ctx } = setup();
    registry.register({ ...imageGenTool, config: { baseURL: "https://x/v1", apiKey: "k" } });
    const r = await tool.execute(
      { code: 'return await tools.search("generate image");' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    // image_gen itself is registered, so the latent note for it is gone —
    // independent capabilities (video_gen) may still report not-enabled.
    expect(r.content).not.toContain("image_gen (NOT ENABLED)");
    rmSync(dir, { recursive: true, force: true });
  });

  it("tools.describe on a latent capability returns the real schema plus enablement", async () => {
    const { dir, tool, ctx } = setup();
    const r = await tool.execute(
      { code: 'return await tools.describe("image_gen");' },
      ctx,
    );
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("NOT ENABLED");
    expect(r.content).toContain("Input schema");
    expect(r.content).toContain('"prompt"');
    expect(r.content).toMatch(/never hand-roll raw API calls/i);
    rmSync(dir, { recursive: true, force: true });
  });

  it("tools.call on a latent capability refuses with enablement guidance", async () => {
    const { dir, tool, ctx } = setup();
    const r = await tool.execute(
      { code: 'await tools.call("image_gen", { prompt: "a cat" });' },
      ctx,
    );
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/not enabled in this session/);
    expect(r.content).toMatch(/config\.imageGen/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("describe on a genuinely unknown tool still throws unknown", async () => {
    const { dir, tool, ctx } = setup();
    const r = await tool.execute({ code: 'await tools.describe("nope");' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/Unknown deferred tool: nope/);
    rmSync(dir, { recursive: true, force: true });
  });
});

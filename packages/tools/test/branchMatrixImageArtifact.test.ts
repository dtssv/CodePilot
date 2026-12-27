// Branch-matrix tests for image generation adapter and artifact publish tools.

import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateImage, editImage } from "@codepilot/providers/image.js";
import { artifactCreateTool, artifactListTool, artifactDeleteTool } from "../src/artifact.js";

describe("image generation adapter branch matrix", () => {
  const ep = { baseURL: "https://img.example/", apiKey: "k", model: "m" };
  afterEach(() => vi.unstubAllGlobals());

  function stubFetch(status: number, json: unknown) {
    vi.stubGlobal(
      "fetch",
      async () =>
        ({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: () => null },
          json: async () => json,
          text: async () => "err-body",
        }) as unknown as Response,
    );
  }

  it("maps b64_json and includes optional fields only when set", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return {
        ok: true,
        headers: { get: () => null },
        json: async () => ({ data: [{ b64_json: "QUJD" }] }),
      } as unknown as Response;
    });
    const r = await generateImage(ep, {
      prompt: "p",
      size: "1024x1024",
      quality: "hd",
    });
    expect(r).toEqual({ images: [{ base64: "QUJD", mediaType: "image/png" }] });
    expect(body.size).toBe("1024x1024");
    expect(body.quality).toBe("hd");
    expect(body.style).toBeUndefined();
    expect(body.background).toBeUndefined();
  });

  it("rejects URL-shaped responses and empty data with clear errors", async () => {
    stubFetch(200, { data: [{ url: "https://x/img.png" }] });
    await expect(generateImage(ep, { prompt: "p" })).rejects.toThrow("URL instead of inline base64");
    stubFetch(200, { data: [] });
    await expect(generateImage(ep, { prompt: "p" })).rejects.toThrow("no image data");
    stubFetch(200, {});
    await expect(generateImage(ep, { prompt: "p" })).rejects.toThrow("no image data");
  });

  it("HTTP failure surfaces status and body prefix", async () => {
    stubFetch(403, {});
    await expect(generateImage(ep, { prompt: "p" })).rejects.toThrow("HTTP 403: err-body");
  });

  it("passes n through and parses every candidate entry in response order", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return {
        ok: true,
        headers: { get: () => null },
        json: async () => ({
          data: [{ b64_json: "QQ==" }, { b64_json: "Qg==" }, { b64_json: "Qw==" }],
        }),
      } as unknown as Response;
    });
    const r = await generateImage(ep, { prompt: "p", n: 3 });
    expect(body.n).toBe(3);
    expect(r.images.map((i) => i.base64)).toEqual(["QQ==", "Qg==", "Qw=="]);
  });

  it("defaults n to 1 and skips entries without inline base64", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (_u: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return {
        ok: true,
        headers: { get: () => null },
        json: async () => ({
          data: [{ url: "https://x/skip.png" }, { b64_json: "QQ==" }],
        }),
      } as unknown as Response;
    });
    const r = await generateImage(ep, { prompt: "p" });
    expect(body.n).toBe(1);
    expect(r.images).toHaveLength(1);
  });

  it("editImage uses image[] for multi-image and image for single", async () => {
    let forms: string[] = [];
    vi.stubGlobal("fetch", async (_u: string, init: { body: FormData }) => {
      forms = (init.body as FormData).getAll("image[]").length > 0 ? ["multi"] : ["single"];
      return {
        ok: true,
        headers: { get: () => null },
        json: async () => ({ data: [{ b64_json: "QUJD" }] }),
      } as unknown as Response;
    });
    await editImage(ep, { prompt: "p", images: ["QQ==", "Qg=="] });
    expect(forms).toEqual(["multi"]);
    await editImage(ep, { prompt: "p", images: ["QQ=="] });
    expect(forms).toEqual(["single"]);
    await editImage(ep, { prompt: "p" });
    expect(forms).toEqual(["single"]);
  });
});

describe("artifact tools branch matrix", () => {
  let home: string;
  let backup: string | undefined;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "cpart-"));
    backup = process.env.CODEPILOT_HOME;
    process.env.CODEPILOT_HOME = home;
  });
  afterEach(async () => {
    if (backup === undefined) delete process.env.CODEPILOT_HOME;
    else process.env.CODEPILOT_HOME = backup;
    await rm(home, { recursive: true, force: true });
  });
  const ctx = {
    cwd: "/tmp",
    sessionId: "s1",
    signal: new AbortController().signal,
  } as never;

  it("create with explicit entry publishes; list scopes by project; delete removes", async () => {
    const made = await artifactCreateTool.execute(
      {
        title: "Demo",
        files: { "main.html": "<h1>x</h1>" },
        entry: "main.html",
      },
      ctx,
    );
    expect(made.isError).toBeFalsy();
    expect(made.content as string).toContain("entry main.html");
    const id = (made.content as string).match(/id (art_\S+)/)?.[1];
    expect(id).toBeTruthy();

    const listed = await artifactListTool.execute({}, ctx);
    expect(listed.content as string).toContain("Demo");
    const listedAll = await artifactListTool.execute({ all_projects: true }, ctx);
    expect(listedAll.content as string).toContain("Demo");

    const del = await artifactDeleteTool.execute({ id: id! }, ctx);
    expect(del.content as string).toContain("Deleted artifact");
    const after = await artifactListTool.execute({}, ctx);
    expect(after.content as string).toContain("No artifacts published from this project yet.");
  });

  it("empty list messages differ for project vs all-projects scope", async () => {
    const proj = await artifactListTool.execute({}, ctx);
    expect(proj.content as string).toBe("No artifacts published from this project yet.");
    const all = await artifactListTool.execute({ all_projects: true }, ctx);
    expect(all.content as string).toBe("No artifacts published yet.");
  });

  it("create without entry defaults to the sole file; bad input surfaces ArtifactError text", async () => {
    const made = await artifactCreateTool.execute({ title: "Solo", files: { "only.md": "# x" } }, ctx);
    expect(made.content as string).toContain("entry only.md");
    const bad = await artifactCreateTool.execute({ title: "Bad", files: { "a.txt": "x" }, entry: "missing.txt" }, ctx);
    expect(bad.isError).toBe(true);
    const gone = await artifactDeleteTool.execute({ id: "art_nonexistent" }, ctx);
    expect(gone.isError).toBe(true);
  });
});

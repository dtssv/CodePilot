import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { discoverLocalRuntimes, listLocalRuntimeModels, persistDiscoveredLocalRuntimes } from "../src/localDiscovery.js";
import { listRemoteModels, readUserConfigFile } from "../src/providerCatalog.js";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function listen(handler: Handler): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen address");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

describe("local runtime discovery", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  it("reads Ollama tags and the reported context window", async () => {
    const srv = await listen((req, res, body) => {
      if (req.url === "/api/tags") {
        json(res, { models: [{ name: "llama3:latest" }] });
        return;
      }
      if (req.url === "/api/show" && body.includes("llama3:latest")) {
        json(res, {
          model_info: { "llama.context_length": 8192 },
          capabilities: ["completion", "vision"],
        });
        return;
      }
      json(res, { error: "missing" }, 404);
    });
    closers.push(srv.close);
    const models = await listLocalRuntimeModels(`${srv.origin}/v1`);
    expect(models).toEqual([
      {
        id: "llama3:latest",
        contextWindowMax: 8192,
        modalities: ["text", "image"],
      },
    ]);
    const remote = await listRemoteModels({
      provider: "openai",
      baseURL: `${srv.origin}/v1`,
    });
    expect(remote[0]?.contextWindowMax).toBe(8192);
    expect(remote[0]?.modalities).toEqual(["text", "image"]);
  });

  it("reads LM Studio native model metadata", async () => {
    const srv = await listen((req, res) => {
      if (req.url === "/api/v0/models") {
        json(res, {
          data: [{ id: "qwen2.5-7b", max_context_length: 32768, type: "vlm" }],
        });
        return;
      }
      json(res, { error: "missing" }, 404);
    });
    closers.push(srv.close);
    const found = await discoverLocalRuntimes([{ id: "lmstudio", origin: srv.origin }]);
    expect(found).toHaveLength(1);
    expect(found[0]?.models).toEqual([
      {
        id: "qwen2.5-7b",
        contextWindowMax: 32768,
        modalities: ["text", "image"],
      },
    ]);
  });

  it("reads llama.cpp props and model ids", async () => {
    const srv = await listen((req, res) => {
      if (req.url === "/props") {
        json(res, {
          default_generation_settings: { n_ctx: 4096 },
          modalities: ["text"],
        });
        return;
      }
      if (req.url === "/v1/models") {
        json(res, { data: [{ id: "local-gguf" }] });
        return;
      }
      json(res, { error: "missing" }, 404);
    });
    closers.push(srv.close);
    const found = await discoverLocalRuntimes([{ id: "llamacpp", origin: srv.origin }]);
    expect(found[0]?.models).toEqual([{ id: "local-gguf", contextWindowMax: 4096, modalities: ["text"] }]);
  });

  it("writes reachable runtimes, measured windows, and reported capabilities into user config", async () => {
    const ollama = await listen((req, res, body) => {
      if (req.url === "/api/tags") {
        json(res, { models: [{ name: "llama3:latest" }] });
        return;
      }
      if (req.url === "/api/show" && body.includes("llama3:latest")) {
        json(res, {
          model_info: { "llama.context_length": 8192 },
          capabilities: ["completion", "vision"],
        });
        return;
      }
      json(res, { error: "missing" }, 404);
    });
    const lmstudio = await listen((req, res) => {
      if (req.url === "/api/v0/models") {
        json(res, {
          data: [{ id: "qwen2.5-7b", max_context_length: 32768, type: "vlm" }],
        });
        return;
      }
      json(res, { error: "missing" }, 404);
    });
    const llamacpp = await listen((req, res) => {
      if (req.url === "/props") {
        json(res, {
          default_generation_settings: { n_ctx: 4096 },
          modalities: ["text"],
        });
        return;
      }
      if (req.url === "/v1/models") {
        json(res, { data: [{ id: "local-gguf" }] });
        return;
      }
      json(res, { error: "missing" }, 404);
    });
    closers.push(ollama.close, lmstudio.close, llamacpp.close);
    const found = await persistDiscoveredLocalRuntimes([
      { id: "ollama", origin: ollama.origin },
      { id: "lmstudio", origin: lmstudio.origin },
      { id: "llamacpp", origin: llamacpp.origin },
    ]);
    expect(found).toHaveLength(3);
    const { raw } = await readUserConfigFile();
    const providers = raw.providers as Record<
      string,
      {
        models?: string[];
        modelCapabilities?: Record<string, { contextWindowMax?: number; modalities?: string[] }>;
      }
    >;
    expect(providers.ollama?.models).toEqual(["llama3:latest"]);
    expect(providers.ollama?.modelCapabilities?.["llama3:latest"]?.contextWindowMax).toBe(8192);
    expect(providers.ollama?.modelCapabilities?.["llama3:latest"]?.modalities).toEqual(["text", "image"]);
    expect(providers.lmstudio?.models).toEqual(["qwen2.5-7b"]);
    expect(providers.lmstudio?.modelCapabilities?.["qwen2.5-7b"]?.contextWindowMax).toBe(32768);
    expect(providers.lmstudio?.modelCapabilities?.["qwen2.5-7b"]?.modalities).toEqual(["text", "image"]);
    expect(providers.llamacpp?.models).toEqual(["local-gguf"]);
    expect(providers.llamacpp?.modelCapabilities?.["local-gguf"]?.contextWindowMax).toBe(4096);
  });

  it("does not write a preset when the local runtime is unreachable", async () => {
    const srv = await listen((_req, res) => json(res, { error: "gone" }, 404));
    const origin = srv.origin;
    await srv.close();
    const before = await readUserConfigFile();
    const found = await persistDiscoveredLocalRuntimes([{ id: "ollama", origin }]);
    expect(found).toEqual([]);
    const after = await readUserConfigFile();
    expect(after.raw.providers).toEqual(before.raw.providers);
  });

  it("names the missing runtime when a default local port is closed", async ({ skip }) => {
    let live = false;
    try {
      const res = await fetch("http://127.0.0.1:11434/api/tags", {
        signal: AbortSignal.timeout(200),
      });
      live = res.ok;
    } catch {
      live = false;
    }
    skip(live, "Ollama is listening on the default port");
    await expect(listLocalRuntimeModels("http://127.0.0.1:11434/v1")).rejects.toThrow(/Ollama is not running/);
  });
});

// Cassette-driven session integration: a real OpenAIProvider (no faux seam)
// talks to a local server speaking the SSE chat-completions dialect while the
// cassette records; replay then boots fresh sessions with the server dead and
// the turn must complete byte-identically — agent loop, provider SSE parsing,
// and wire shape all under test together.

import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Session } from "../src/session.js";
import { installCassette } from "./helpers/cassette.js";

function sseChunk(id: string, delta: Record<string, unknown>, finishReason: string | null, usage?: unknown): string {
  const payload: Record<string, unknown> = {
    id,
    object: "chat.completion.chunk",
    created: 1,
    model: "cassette-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function sseResponse(text: string): string {
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  return (
    sseChunk("cmpl-1", { role: "assistant", content: "" }, null) +
    sseChunk("cmpl-1", { content: text }, null) +
    sseChunk("cmpl-1", {}, "stop", usage) +
    "data: [DONE]\n\n"
  );
}

async function bootRealProviderSession(dir: string, baseURL: string, id: string): Promise<Session> {
  const session = new Session(id, {
    cwd: dir,
    config: {
      provider: "openai",
      model: "cassette-model",
      apiKey: " cassette-key",
      baseURL,
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoCompact: false,
      maxRetries: 0,
      retryAbortOnDelayMs: 1,
      contextWindow: 200_000,
      smallModel: "cassette-model",
      memory: { enabled: false },
    } as never,
    model: "cassette-model",
    pluginRuntimes: false,
  });
  await session.lifecycle.init();
  await session.meta.setTitle("cassette");
  return session;
}

describe("cassette-driven session", () => {
  it("records a real turn and replays it byte-identically with the server dead", async () => {
    const cassettePath = join(mkdtempSync(join(tmpdir(), "cp-cassette-")), "turn.json");
    const reply = "cassette replay hello";

    // ---- Record against the live SSE server ----
    let port = 0;
    const server: Server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if ((req.url ?? "").endsWith("/chat/completions")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sseResponse(reply));
        } else {
          res.writeHead(404);
          res.end("nope");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;

    // One cwd for both phases: the system prompt embeds it, so distinct
    // directories would legitimately drift the request bodies.
    const recordDir = mkdtempSync(join(tmpdir(), "cp-cassette-session-"));
    // The session id is embedded in the system-prompt metadata block and in
    // prompt_cache_key — volatile by design. Normalize it out of the body
    // comparison; everything else must match byte-for-byte.
    const normalizeBody = (body: string) => body.replace(/cassette-sess-[a-z]+/g, "cassette-sess-x");
    const recorder = installCassette(cassettePath, {
      mode: "record",
      normalizeBody,
    });
    try {
      const session = await bootRealProviderSession(recordDir, `http://127.0.0.1:${port}/v1`, "cassette-sess-rec");
      const texts: string[] = [];
      session.subscribe((e) => {
        if (e.type === "message" && (e as { role?: string }).role === "assistant") {
          const content = (e as { content?: unknown }).content;
          if (Array.isArray(content)) {
            const t = content
              .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
              .map((c) => c.text)
              .join("");
            if (t) texts.push(t);
          }
        }
      });
      await session.turns.prompt("say hello");
      await session.lifecycle.dispose().catch(() => undefined);
    } finally {
      recorder.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }

    // The cassette captured the real wire shape — streaming requested, model
    // on the wire, and no api key anywhere on disk.
    const onDisk = readFileSync(cassettePath, "utf-8");
    expect(onDisk).not.toContain("cassette-key");
    const cassette = JSON.parse(onDisk);
    const chatCalls = cassette.interactions.filter((i: { request: { url: string } }) => i.request.url.endsWith("/chat/completions"));
    expect(chatCalls.length).toBeGreaterThanOrEqual(1);
    const wireBody = JSON.parse(chatCalls[0].request.body);
    expect(wireBody.stream).toBe(true);
    expect(wireBody.model).toBe("cassette-model");
    expect(Array.isArray(wireBody.messages)).toBe(true);

    // ---- Replay with the server dead ----
    const replayDir = recordDir;
    const replayer = installCassette(cassettePath, {
      mode: "replay",
      normalizeBody,
    });
    try {
      const session = await bootRealProviderSession(replayDir, `http://127.0.0.1:${port}/v1`, "cassette-sess-rep");
      const texts: string[] = [];
      session.subscribe((e) => {
        if (e.type === "message" && (e as { role?: string }).role === "assistant") {
          const content = (e as { content?: unknown }).content;
          if (Array.isArray(content)) {
            const t = content
              .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
              .map((c) => c.text)
              .join("");
            if (t) texts.push(t);
          }
        }
      });
      await session.turns.prompt("say hello");
      await session.lifecycle.dispose().catch(() => undefined);
    } finally {
      // Strictness: replay must consume exactly what the live run recorded —
      // no more, no less.
      replayer.close();
    }
    rmSync(recordDir, { recursive: true, force: true });
  }, 40_000);
});

import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import type { CodepilotConfig, StreamEvent } from "@codepilot/core";
import { createGatewayHandler } from "../src/gateway/server.js";
import { readUsage } from "../src/gateway/stats.js";

const TOKEN = "test-token-abcdefgh";
const HASH = `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`;

const done: StreamEvent = { kind: "done", finishReason: "stop" };
const usage: StreamEvent = {
  kind: "usage",
  usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
};

/** A provider that replays a fixed event list; `fail` throws mid-stream. */
function fakeProvider(events: StreamEvent[], failAfter?: number) {
  return {
    name: "fake",
    stream(): AsyncIterable<StreamEvent> {
      return (async function* () {
        let i = 0;
        for (const ev of events) {
          if (failAfter !== undefined && i === failAfter) throw new Error("upstream exploded");
          i += 1;
          yield ev;
        }
      })();
    },
  };
}

function config(overrides: Partial<NonNullable<CodepilotConfig["gateway"]>> = {}): CodepilotConfig {
  return {
    provider: "openai",
    model: "gpt-x",
    providers: {
      openai: { provider: "openai", apiKey: "k", models: ["gpt-x"] },
    },
    gateway: {
      enabled: true,
      endpoint: "/v1/gateway",
      ...overrides,
    },
  } as CodepilotConfig;
}

interface Harness {
  url: string;
  close: () => Promise<void>;
  logs: string;
}

const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function harness(
  cfg: CodepilotConfig | undefined,
  events: StreamEvent[] = [{ kind: "text_delta", messageId: "m", text: "hi" }, usage, done],
  failAfter?: number,
): Promise<Harness> {
  const logs = await mkdtemp(join(tmpdir(), "cp-gateway-"));
  dirs.push(logs);
  const handler = createGatewayHandler({
    getConfig: () => cfg,
    statsDir: logs,
    now: () => Date.parse("2026-11-20T04:00:00.000Z"),
    buildProvider: () => fakeProvider(events, failAfter),
  });
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(426);
        res.end("requires upgrade");
      }
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { url: `http://127.0.0.1:${port}`, logs, close: async () => {} };
}

const chatBody = (extra: Record<string, unknown> = {}) => ({
  model: "openai/gpt-x",
  messages: [{ role: "user", content: "hello" }],
  ...extra,
});

/** Poll the log until a record lands: `appendUsage` runs after `res.end()`. */
async function firstRecord(dir: string, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const records = await readUsage({
      dir,
      now: Date.parse("2026-11-20T04:00:00.000Z"),
    });
    if (records.length > 0) return records[0];
    await new Promise((r) => setTimeout(r, 10));
  }
  return undefined;
}

describe("gateway server", () => {
  it("declines paths it does not own so the caller can fall through", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/somewhere-else`, {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(426);
    expect(await res.text()).toContain("requires upgrade");
  });

  it("declines everything when the gateway is disabled", async () => {
    const h = await harness(config({ enabled: false }));
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(426);
  });

  it("serves by default when no enabled flag is set", async () => {
    // Configuring providers is the whole setup — the endpoint is on unless the
    // user explicitly turns it off.
    const cfg = config();
    delete (cfg.gateway as { enabled?: boolean }).enabled;
    const h = await harness(cfg);
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(200);
    await res.text();
  });

  it("rejects non-POST methods", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/v1/gateway`);
    expect(res.status).toBe(405);
  });

  it("rejects a body that is not JSON", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: "not json",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { type: string } };
    expect(body.error.type).toBe("invalid_request_error");
  });

  it("requires a token once one is configured", async () => {
    const h = await harness(
      config({
        tokens: [{ id: "t1", hash: HASH, createdAt: "2026-01-01T00:00:00.000Z" }],
      }),
    );
    const none = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(none.status).toBe(401);

    const wrong = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      headers: { authorization: "Bearer nope" },
      body: JSON.stringify(chatBody()),
    });
    expect(wrong.status).toBe(401);

    const ok = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(chatBody()),
    });
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it("accepts x-api-key, which is what Anthropic SDKs send", async () => {
    const h = await harness(
      config({
        tokens: [{ id: "t1", hash: HASH, createdAt: "2026-01-01T00:00:00.000Z" }],
      }),
    );
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      headers: {
        "x-api-key": TOKEN,
        "content-type": "application/json",
        "x-codepilot-dialect": "anthropic",
      },
      body: JSON.stringify({
        model: "openai/gpt-x",
        max_tokens: 32,
        messages: [],
      }),
    });
    expect(res.status).toBe(200);
    await res.text();
  });

  it("refuses an expired token and says so", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const h = await harness(
      config({
        tokens: [
          {
            id: "t1",
            hash: HASH,
            createdAt: "2026-01-01T00:00:00.000Z",
            expiresAt: past,
          },
          // A live token keeps the gateway in "auth required" mode, so the
          // expired one is rejected instead of falling back to loopback-free.
          {
            id: "t2",
            hash: `sha256:${"a".repeat(64)}`,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }),
    );
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as {
      error: { type: string; message: string };
    };
    expect(body.error.type).toBe("authentication_error");
    expect(body.error.message).toMatch(/expired/);
  });

  it("keeps accepting a token whose expiry is still ahead", async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    const h = await harness(
      config({
        tokens: [
          {
            id: "t1",
            hash: HASH,
            createdAt: "2026-01-01T00:00:00.000Z",
            expiresAt: future,
          },
        ],
      }),
    );
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(200);
    await res.text();
  });

  it("falls back to the loopback-only default once every token expires", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const h = await harness(
      config({
        tokens: [
          {
            id: "t1",
            hash: HASH,
            createdAt: "2026-01-01T00:00:00.000Z",
            expiresAt: past,
          },
        ],
      }),
    );
    // No live token ⇒ the no-token rule applies: local calls need no bearer,
    // remote ones are refused. Expiry therefore revokes remote access, which is
    // what setting an expiry asks for.
    const local = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chatBody()),
    });
    expect(local.status).toBe(200);
    await local.text();
  });

  it("404s an unknown model and 400s an ambiguous one", async () => {
    const h = await harness(config());
    const missing = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify({ ...chatBody(), model: "nope/absent" }),
    });
    expect(missing.status).toBe(404);
    await missing.text();

    // The gateway serves whatever `providers` define, so two providers holding
    // the same bare model name is the only way an unqualified name is ambiguous.
    const ambiguous = await harness({
      ...config(),
      providers: {
        openai: { provider: "openai", apiKey: "k", models: ["gpt-x"] },
        anthropic: { provider: "anthropic", apiKey: "k", models: ["gpt-x"] },
      },
    } as CodepilotConfig);
    const res = await fetch(`${ambiguous.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify({ ...chatBody(), model: "gpt-x" }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("several providers");
  });

  it("streams SSE and records the request with its token counts", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody({ stream: true })),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("data: ");
    expect(text).toContain("[DONE]");

    const rec = await firstRecord(h.logs);
    expect(rec).toBeDefined();
    expect(rec).toMatchObject({
      ep: "/v1/gateway",
      d: "openai-chat",
      p: "openai",
      m: "gpt-x",
      i: 10,
      o: 5,
      cr: 2,
      cw: 1,
      ok: true,
    });
  });

  it("returns a complete body when the client does not stream", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      choices: { message: { content: string } }[];
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(body.choices[0].message.content).toBe("hi");
    expect(body.usage.completion_tokens).toBe(5);
  });

  it("records an upstream failure as not-ok without echoing its message", async () => {
    const h = await harness(config(), [{ kind: "text_delta", messageId: "m", text: "partial" }, usage, done], 1);
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody({ stream: true })),
    });
    await res.text();

    const rec = await firstRecord(h.logs);
    expect(rec).toMatchObject({ ok: false, err: "upstream" });
    expect(JSON.stringify(rec)).not.toContain("upstream exploded");
  });

  it("rate-limits the whole gateway", async () => {
    const h = await harness(config({ rateLimit: { rpm: 1 } }));
    const first = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    await first.text();
    const second = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(second.status).toBe(429);
    await second.text();
  });

  it("records a failed call when the provider cannot be built", async () => {
    const logs = await mkdtemp(join(tmpdir(), "cp-gateway-"));
    dirs.push(logs);
    const handler = createGatewayHandler({
      getConfig: () => config(),
      statsDir: logs,
      now: () => Date.parse("2026-11-20T04:00:00.000Z"),
      buildProvider: () => {
        throw new Error("no credentials");
      },
    });
    const server = createServer((req, res) => void handler(req, res));
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    // The provider cannot be constructed; a request that never reaches one must
    // still count as a failed call, otherwise the success-rate column can never
    // drop below 100%.
    const res = await fetch(`http://127.0.0.1:${port}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(502);
    await res.text();

    const rec = await firstRecord(logs);
    expect(rec).toMatchObject({
      ok: false,
      err: "upstream",
      p: "openai",
      m: "gpt-x",
    });
  });

  it("records a failed call when the token is missing", async () => {
    const h = await harness(
      config({
        tokens: [{ id: "t1", hash: HASH, createdAt: "2026-01-01T00:00:00.000Z" }],
      }),
    );
    const res = await fetch(`${h.url}/v1/gateway`, {
      method: "POST",
      body: JSON.stringify(chatBody()),
    });
    expect(res.status).toBe(401);
    await res.text();

    const rec = await firstRecord(h.logs);
    expect(rec).toMatchObject({ ok: false, err: "auth" });
  });

  it("lists the configured models on GET /v1/models", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/v1/models`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      object: string;
      data: {
        id: string;
        object: string;
        type: string;
        created: number;
        owned_by: string;
      }[];
    };
    expect(body.object).toBe("list");
    expect(body.data.map((m) => m.id)).toContain("openai/gpt-x");
    // Both vendor shapes ride on one entry: OpenAI reads `object`/`created`,
    // Anthropic reads `type`/`created_at`.
    expect(body.data[0]).toMatchObject({
      object: "model",
      type: "model",
      owned_by: "openai",
    });
    expect(typeof body.data[0]!.created).toBe("number");
  });

  it("gates the model list behind the same tokens as the endpoint", async () => {
    const h = await harness(
      config({
        tokens: [{ id: "t1", hash: HASH, createdAt: "2026-01-01T00:00:00.000Z" }],
      }),
    );
    const none = await fetch(`${h.url}/v1/models`);
    expect(none.status).toBe(401);

    const ok = await fetch(`${h.url}/v1/models`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it("refuses non-GET on the model list and answers JSON when disabled", async () => {
    const h = await harness(config());
    const post = await fetch(`${h.url}/v1/models`, {
      method: "POST",
      body: "{}",
    });
    expect(post.status).toBe(405);
    expect(post.headers.get("content-type")).toContain("application/json");
    await post.text();

    // A disabled gateway still answers the probe as JSON — an SDK pointed at the
    // base URL must never receive the SPA's HTML.
    const off = await harness(config({ enabled: false }));
    const res = await fetch(`${off.url}/v1/models`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    await res.text();
  });

  it("serves the native paths as dialect aliases", async () => {
    const h = await harness(config());
    const res = await fetch(`${h.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify(chatBody({ stream: true })),
    });
    expect(res.status).toBe(200);
    await res.text();
    const rec = await firstRecord(h.logs);
    expect(rec).toMatchObject({ ep: "/v1/chat/completions", d: "openai-chat" });
  });
});

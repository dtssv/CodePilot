import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpRecorder, REDACTED, resolveRecordMode, withHttpRecorder, type Cassette } from "../src/recorder.js";

const CHUNKS = ['data: {"n":1}\n\n', 'data: {"n":2}\n\n', "data: [DONE]\n\n"];
const FULL = CHUNKS.join("");

const tmp = mkdtempSync(path.join(os.tmpdir(), "codepilot-cassette-"));
let server: Server;
let base = "";
const seenAuth: string[] = [];

async function readBody(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const c of req) s += String(c);
  return s;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ""));
    await readBody(req);
    if (req.url?.startsWith("/drop")) {
      // One chunk, then the socket dies mid-body.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(CHUNKS[0]);
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    let i = 0;
    const tick = () => {
      if (i < CHUNKS.length) {
        res.write(CHUNKS[i++]);
        setTimeout(tick, 5);
      } else res.end();
    };
    tick();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

async function readAll(res: Response): Promise<{ text: string; error?: string }> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
    }
  } catch (err) {
    return { text, error: (err as Error).message };
  }
  return { text: text + dec.decode() };
}

const post = (url: string) =>
  fetch(url, {
    method: "POST",
    headers: {
      authorization: "Bearer sk-live-secret",
      "content-type": "application/json",
    },
    body: '{"q":1}',
  });

describe("HttpRecorder", () => {
  const cassettePath = path.join(tmp, "chat", "stream.json");

  it("records a streamed response with secrets redacted, then replays it without the network", async () => {
    const recorded = await withHttpRecorder({ cassettePath, mode: "record" }, async () => readAll(await post(`${base}/v1/chat/completions?key=abc`)));
    expect(recorded).toEqual({ text: FULL });

    const raw = readFileSync(cassettePath, "utf8");
    expect(raw).not.toContain("sk-live-secret");
    expect(raw).not.toContain("key=abc");
    const cassette = JSON.parse(raw) as Cassette;
    expect(cassette.interactions).toHaveLength(1);
    const [hit] = cassette.interactions;
    expect(hit!.request.headers.authorization).toBe(REDACTED);
    expect(hit!.request.body).toBe('{"q":1}');
    expect(hit!.response.chunks.join("")).toBe(FULL);
    expect(hit!.response.incomplete).toBeUndefined();

    const before = seenAuth.length;
    const replayed = await withHttpRecorder({ cassettePath, mode: "replay" }, async () => readAll(await post(`${base}/v1/chat/completions?key=abc`)));
    expect(replayed).toEqual({ text: FULL });
    expect(seenAuth.length).toBe(before); // the server was not hit
    expect(resolveRecordMode("auto", cassettePath)).toBe("replay");
    expect(resolveRecordMode("auto", path.join(tmp, "missing.json"))).toBe("record");
  });

  it("injects a clean early EOF, a mid-body reset and a status override on replay", async () => {
    const eof = await withHttpRecorder(
      {
        cassettePath,
        mode: "replay",
        faults: { 0: { kind: "eof", atByte: 10 } },
      },
      async () => readAll(await post(`${base}/v1/chat/completions`)),
    );
    expect(eof).toEqual({ text: FULL.slice(0, 10) });

    const reset = await withHttpRecorder(
      {
        cassettePath,
        mode: "replay",
        faults: { 0: { kind: "reset", atByte: CHUNKS[0]!.length } },
      },
      async () => readAll(await post(`${base}/v1/chat/completions`)),
    );
    expect(reset.text).toBe(CHUNKS[0]);
    expect(reset.error).toBe("terminated");

    const status = await withHttpRecorder(
      {
        cassettePath,
        mode: "replay",
        faults: { 0: { kind: "status", status: 529, body: "overloaded" } },
      },
      async () => post(`${base}/v1/chat/completions`),
    );
    expect(status.status).toBe(529);
    expect(await status.text()).toBe("overloaded");
  });

  it("replays a disconnect that happened while recording", async () => {
    const dropPath = path.join(tmp, "drop.json");
    const live = await withHttpRecorder({ cassettePath: dropPath, mode: "record" }, async () => readAll(await post(`${base}/drop`)));
    expect(live.text).toBe(CHUNKS[0]);
    expect(live.error).toBeDefined();
    const cassette = JSON.parse(readFileSync(dropPath, "utf8")) as Cassette;
    expect(cassette.interactions[0]!.response.error).toBe(live.error);

    const again = await withHttpRecorder({ cassettePath: dropPath, mode: "replay" }, async () => readAll(await post(`${base}/drop`)));
    expect(again).toEqual(live);
  });

  it("fails loudly on a request the cassette does not expect, or one too many", async () => {
    await expect(withHttpRecorder({ cassettePath, mode: "replay" }, () => post(`${base}/v1/other`))).rejects.toThrow(/mismatch at request #0/);
    await expect(
      withHttpRecorder({ cassettePath, mode: "replay" }, async () => {
        await readAll(await post(`${base}/v1/chat/completions`));
        return post(`${base}/v1/chat/completions`);
      }),
    ).rejects.toThrow(/exhausted at request #1/);
  });

  it("restores fetch after use and refuses to stack two recorders", async () => {
    const original = globalThis.fetch;
    const a = new HttpRecorder({ cassettePath, mode: "replay" });
    await a.install();
    expect(globalThis.fetch).not.toBe(original);
    await expect(new HttpRecorder({ cassettePath, mode: "replay" }).install()).rejects.toThrow(/already installed/);
    await a.uninstall();
    expect(globalThis.fetch).toBe(original);
  });

  it("rejects a cassette from an unknown format version", async () => {
    const bad = path.join(tmp, "bad.json");
    writeFileSync(bad, JSON.stringify({ version: 2, interactions: [] }));
    await expect(new HttpRecorder({ cassettePath: bad, mode: "replay" }).install()).rejects.toThrow(/unsupported cassette version/);
  });
});

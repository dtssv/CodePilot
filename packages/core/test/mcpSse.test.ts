// MCP SSE transport parsing: the framing layer every server-pushed envelope
// crosses. Pins the edge cases a hostile or sloppy server can produce —
// multi-line data, chunk-split frames, comments, non-JSON tolerance.

import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseSseResponse, parseSseStream } from "@codepilot/mcp/mcp-sse.js";

function frame(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

describe("parseSseResponse", () => {
  it("parses a single data frame into a JSON-RPC envelope", () => {
    const rpc = { jsonrpc: "2.0", id: 1, result: { ok: true } };
    expect(parseSseResponse(frame(rpc))).toEqual([rpc]);
  });

  it("joins multi-line data fields with a newline before parsing", () => {
    // Per the SSE spec multiple data: lines concatenate with a newline — the
    // shape a newline-bearing JSON string value takes on the wire.
    const rpc = { jsonrpc: "2.0", id: 1, result: { text: "line1\nline2" } };
    // Pretty-printed JSON: the line break lands in whitespace BETWEEN tokens,
    // so the newline-joined data parses. (A literal newline inside a JSON
    // string token is invalid JSON — the spec-correct join is whitespace-shaped.)
    const body =
      'data: {"jsonrpc":"2.0","id":1,\n' +
      'data: "result":{"text":"line1\\nline2"}}\n\n';
    expect(parseSseResponse(body)).toEqual([rpc]);
  });

  it("ignores comment lines and non-JSON frames without throwing", () => {
    const rpc = { jsonrpc: "2.0", id: 2, result: null };
    const body = `: keepalive\n${frame(rpc)}data: {broken json\n\n: trailing\n`;
    expect(parseSseResponse(body)).toEqual([rpc]);
  });

  it("handles CRLF line endings and multiple events in one blob", () => {
    const a = { jsonrpc: "2.0", id: 1, result: "a" };
    const b = { jsonrpc: "2.0", id: 2, result: "b" };
    const body = frame(a).replace(/\n/g, "\r\n") + frame(b).replace(/\n/g, "\r\n");
    expect(parseSseResponse(body)).toEqual([a, b]);
  });

  it("returns an empty list for empty or content-free input", () => {
    expect(parseSseResponse("")).toEqual([]);
    expect(parseSseResponse(": only comments\n\n")).toEqual([]);
  });
});

describe("parseSseStream", () => {
  async function collect(stream: Readable): Promise<{ event: string; data: string }[]> {
    const out: { event: string; data: string }[] = [];
    for await (const f of parseSseStream(stream)) out.push(f);
    return out;
  }

  it("yields frames with their event type", async () => {
    const stream = Readable.from(["event: endpoint\ndata: /messages?id=1\n\ndata: plain\n\n"]);
    expect(await collect(stream)).toEqual([
      { event: "endpoint", data: "/messages?id=1" },
      { event: "message", data: "plain" },
    ]);
  });

  it("assembles frames split across chunk boundaries", async () => {
    const stream = new Readable({ read() {} });
    const framesP = collect(stream);
    // Write a frame in three pieces, mid-line splits included.
    stream.push("data: partial");
    stream.push("-json-continues\n");
    stream.push("data: second-line\n\nevent: mess");
    stream.push("age\ndata: done\n\n");
    stream.push(null);
    expect(await framesP).toEqual([
      { event: "message", data: "partial-json-continues\nsecond-line" },
      { event: "message", data: "done" },
    ]);
  });

  it("discards a trailing frame never terminated by a blank line (WHATWG)", async () => {
    // The stream parser only dispatches on blank-line event boundaries; a
    // frame cut short by connection loss is incomplete and must not dispatch
    // (its JSON would be partial anyway). The lenient path is parseSseResponse,
    // which flushes short POST-response blobs — the two paths differ on purpose.
    const stream = Readable.from(["data: no-terminator"]);
    expect(await collect(stream)).toEqual([]);
    // A fully terminated frame still dispatches normally.
    const terminated = Readable.from(["data: almost\n\n"]);
    expect(await collect(terminated)).toEqual([{ event: "message", data: "almost" }]);
  });

  it("strips the single optional space after the colon but preserves the rest", async () => {
    const stream = Readable.from(["data:  two-spaces-preserved\n\n"]);
    // First space consumed, second survives.
    expect(await collect(stream)).toEqual([{ event: "message", data: " two-spaces-preserved" }]);
  });

  it("terminates promptly when the abort signal fires", async () => {
    const stream = new Readable({ read() {} }); // never emits, never ends
    const ac = new AbortController();
    const out: unknown[] = [];
    const done = (async () => {
      for await (const f of parseSseStream(stream, ac.signal)) out.push(f);
    })();
    ac.abort();
    await expect(Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("hung")), 2000))])).resolves.toBeUndefined();
    expect(out).toEqual([]);
  });
});

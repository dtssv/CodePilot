// A local endpoint speaking the OpenAI chat stream, for tests whose model call
// happens in another process and so cannot be handed a scripted provider.

import { createServer } from "node:http";

export type WireTurn = { text: string } | { tool: string; input: unknown };

export interface FakeOpenAi {
  url: string;
  /** Request bodies, in arrival order. */
  bodies: string[];
  close(): Promise<void>;
}

function deltaOf(turn: WireTurn, call: number): { delta: object; finish_reason: string } {
  if ("text" in turn)
    return {
      delta: { role: "assistant", content: turn.text },
      finish_reason: "stop",
    };
  const fn = { name: turn.tool, arguments: JSON.stringify(turn.input) };
  return {
    delta: {
      role: "assistant",
      tool_calls: [{ index: 0, id: `tc_${call}`, type: "function", function: fn }],
    },
    finish_reason: "tool_calls",
  };
}

/** Answers the n-th request with the n-th turn; the last turn repeats. */
export async function fakeOpenAi(turns: readonly WireTurn[]): Promise<FakeOpenAi> {
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    const turn = turns[Math.min(bodies.length, turns.length) - 1]!;
    const chunk = {
      id: `chunk_${bodies.length}`,
      object: "chat.completion.chunk",
      choices: [{ index: 0, ...deltaOf(turn, bodies.length) }],
    };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

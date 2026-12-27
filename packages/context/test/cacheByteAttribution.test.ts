// Cache-miss attribution is decided from the bytes that were actually sent.
// Injecting a change into system, tools, or history must name that region by
// the first differing byte, not by a parallel hash table.

import { describe, expect, it } from "vitest";
import { firstSentPrefixChange, serializeSentPrefix } from "../src/cacheAttribution.js";

const tools = [{ name: "bash", description: "run", inputSchema: { type: "object" } }];
const system = "static system prompt";
const messages = [
  { role: "user", content: [{ type: "text", text: "hello" }] },
  { role: "assistant", content: [{ type: "text", text: "hi" }] },
];

describe("sent-byte cache attribution", () => {
  it("reports no prefix break when the next request only appends history", () => {
    const prev = serializeSentPrefix({ tools, system, messages });
    const next = serializeSentPrefix({
      tools,
      system,
      messages: [...messages, { role: "user", content: [{ type: "text", text: "more" }] }],
    });
    expect(firstSentPrefixChange(prev, next)).toEqual({
      region: "append",
      offset: prev.bytes.length,
    });
  });

  it("attributes a system-prompt injection to the system region", () => {
    const prev = serializeSentPrefix({ tools, system, messages });
    const next = serializeSentPrefix({
      tools,
      system: "static system prompt CHANGED",
      messages,
    });
    const change = firstSentPrefixChange(prev, next);
    expect(change.region).toBe("system");
    expect(change.offset).toBeGreaterThanOrEqual(prev.toolsEnd);
    expect(change.offset).toBeLessThan(prev.systemEnd);
  });

  it("attributes a tool-schema injection to the tools region", () => {
    const prev = serializeSentPrefix({ tools, system, messages });
    const next = serializeSentPrefix({
      tools: [
        {
          name: "bash",
          description: "run differently",
          inputSchema: { type: "object" },
        },
      ],
      system,
      messages,
    });
    const change = firstSentPrefixChange(prev, next);
    expect(change.region).toBe("tools");
    expect(change.offset).toBeLessThan(prev.toolsEnd);
  });

  it("attributes a history rewrite to the history region", () => {
    const prev = serializeSentPrefix({ tools, system, messages });
    const next = serializeSentPrefix({
      tools,
      system,
      messages: [{ role: "user", content: [{ type: "text", text: "hello rewritten" }] }, messages[1]!],
    });
    const change = firstSentPrefixChange(prev, next);
    expect(change.region).toBe("history");
    expect(change.offset).toBeGreaterThanOrEqual(prev.systemEnd);
  });
});

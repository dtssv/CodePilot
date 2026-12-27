// Native-compaction window splice: an adopted server-compacted window replaces
// exactly the covered message prefix in the Responses input array — never
// more, never less, and verbatim (the window is the new stable cache prefix).

import { describe, expect, it } from "vitest";
import { buildResponsesInput } from "../src/openaiResponsesApi.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";

function user(text: string): ProviderMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("buildResponsesInput native window splice", () => {
  const messages = [user("m1"), user("m2"), user("m3"), user("m4")];
  const window = [
    { type: "compaction_item", id: "c1" },
    { role: "user", content: [{ type: "input_text", text: "compressed" }] },
  ];

  it("replaces exactly the covered prefix, verbatim and in order", () => {
    const out = buildResponsesInput(messages, {
      coversMessages: 2,
      items: window,
    }) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual(window[0]);
    expect(out[1]).toEqual(window[1]);
    // remaining two messages follow as ordinary translated items
    const texts = JSON.stringify(out.slice(2));
    expect(texts).toContain("m3");
    expect(texts).toContain("m4");
    expect(texts).not.toContain("m1");
    expect(texts).not.toContain("m2");
  });

  it("zero coverage degenerates to the plain translation", () => {
    const withZero = buildResponsesInput(messages, {
      coversMessages: 0,
      items: window,
    });
    const plain = buildResponsesInput(messages);
    expect(JSON.stringify(withZero)).toBe(JSON.stringify(plain));
  });

  it("no prefix degenerates to the plain translation", () => {
    const out = buildResponsesInput(messages);
    expect(JSON.stringify(out)).toContain("m1");
    expect(JSON.stringify(out)).toContain("m4");
  });

  it("coverage beyond the message count is clamped, never negative-splices", () => {
    const out = buildResponsesInput(messages, {
      coversMessages: 99,
      items: window,
    }) as unknown[];
    // everything is covered: output is exactly the window, nothing else
    expect(out).toHaveLength(window.length);
    expect(JSON.stringify(out)).not.toContain("m1");
  });
});

import { describe, expect, it } from "vitest";
import { elicitationToAsk } from "../src/mcpElicitation.js";

describe("elicitationToAsk", () => {
  it("marks the asking MCP server on the question request", () => {
    const ask = elicitationToAsk("notes", { message: "Your name?" });
    expect(ask.request.source).toEqual({ kind: "mcp", server: "notes" });
    expect(ask.request.questions[0]?.question).toBe("Your name?");
  });

  it("maps a form schema onto questions and back onto accept data", () => {
    const ask = elicitationToAsk("notes", {
      message: "Fill this in",
      requestedSchema: {
        type: "object",
        properties: {
          name: { type: "string", title: "Name" },
          ok: { type: "boolean", title: "OK" },
        },
        required: ["name"],
      },
    });
    expect(ask.request.questions.map((q) => q.id)).toEqual(["__intro__", "name", "ok"]);
    expect(ask.toResult({ name: "Ada", ok: "Yes" })).toEqual({
      action: "accept",
      content: { name: "Ada", ok: true },
      data: { name: "Ada", ok: true },
    });
  });

  it("maps a URL elicitation Accept/Decline onto the protocol actions", () => {
    const ask = elicitationToAsk("notes", {
      mode: "url",
      url: "https://example.test/form",
      message: "Open the form",
    });
    expect(ask.request.questions[0]?.warning).toContain("https://example.test/form");
    expect(ask.request.questions[0]?.warning).toContain("notes");
    expect(ask.toResult({ __url__: "Accept" })).toEqual({ action: "accept" });
    expect(ask.toResult({ __url__: "Decline" })).toEqual({ action: "decline" });
    expect(ask.toResult({})).toEqual({ action: "cancel" });
  });

  it("fills omitted fields from schema defaults on accept", () => {
    const ask = elicitationToAsk("notes", {
      message: "defaults",
      requestedSchema: {
        type: "object",
        properties: {
          name: { type: "string", default: "John Doe" },
          age: { type: "integer", default: 30 },
        },
      },
    });
    expect(ask.toResult({ __intro__: "ok" })).toEqual({
      action: "accept",
      content: { name: "John Doe", age: 30 },
      data: { name: "John Doe", age: 30 },
    });
  });
});

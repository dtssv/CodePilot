// ask_user answer-rendering matrix: restated Q/A pairs, multi-select joins,
// no-answer markers, and the all-declined shape the model steers off.

import { describe, expect, it } from "vitest";

import { zodToJsonSchema } from "@codepilot/kernel/types.js";
import { askUserQuestionTool } from "@codepilot/tools/askUser.js";

function host(answers: Record<string, unknown> = {}) {
  return {
    askUser: async () => answers,
  } as never;
}

function questions(n = 1) {
  return Array.from({ length: n }, (_, i) => ({
    id: `q${i + 1}`,
    question: `Question ${i + 1}?`,
  }));
}

describe("askUserQuestionTool rendering", () => {
  it("documents the UI-provided Other answer and recommended-option format", () => {
    expect(askUserQuestionTool.description).toContain('built-in free-form "Other" answer');
    expect(askUserQuestionTool.description).toContain("never add catch-all options");
    expect(askUserQuestionTool.description).toContain('suffix its label with "(Recommended)"');
    expect(askUserQuestionTool.description).toContain("Single-select is the default and mutually exclusive");
  });

  it("documents single-select and free-text defaults on the schema fields", () => {
    const schema = zodToJsonSchema(askUserQuestionTool.inputSchema) as {
      properties: {
        questions: {
          items: {
            properties: {
              options: { description?: string };
              multi_select: { description?: string };
            };
          };
        };
      };
    };
    const fields = schema.properties.questions.items.properties;
    expect(fields.options.description).toContain('UI always adds a free-form "Other" answer');
    expect(fields.options.description).toContain("omit options for a free-text-only question");
    expect(fields.multi_select.description).toContain("default false (single choice, mutually exclusive)");
  });

  it("headless sessions error out with the default-and-document guidance", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions() } as never, {} as never);
    expect(out.isError).toBe(true);
    expect(out.content).toContain("no interactive user channel");
  });

  it("restates each question next to its answer", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions(2) } as never, host({ q1: "yes", q2: "no" }));
    expect(out.content).toContain("Q (q1): Question 1?\nA: yes");
    expect(out.content).toContain("Q (q2): Question 2?\nA: no");
    expect(out.content).toContain("User answers:");
  });

  it("multi-select arrays join into a comma list", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions() } as never, host({ q1: ["a", "b", "c"] }));
    expect(out.content).toContain("A: a, b, c");
  });

  it("missing answers render the no-answer marker", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions() } as never, host({}));
    expect(out.content).toContain("A: (no answer)");
  });

  it("all-declined answers produce the did-not-pick shape", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions(2) } as never, host({ q1: "", q2: undefined }));
    expect(out.content).toContain("The user did not pick an answer:");
    expect(out.content).not.toContain("User answers:");
  });

  it("stop-phrased answers count as declined", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions() } as never, host({ q1: "停止提问" }));
    expect(out.content).toContain("The user did not pick an answer:");
  });

  it("one real answer among declines flips to the answers shape", async () => {
    const out = await askUserQuestionTool.execute({ questions: questions(2) } as never, host({ q1: "", q2: "real choice" }));
    expect(out.content).toContain("User answers:");
    expect(out.content).not.toContain("did not pick");
  });
});

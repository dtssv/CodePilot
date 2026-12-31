// ask_user_question: structured Q&A the host renders and answers; headless
// sessions error out so the model falls back to a reasonable default.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";

const questionSchema = z.object({
  id: z.string().min(1).describe("Stable id echoed in answers map."),
  header: z.string().optional().describe("Short heading."),
  question: z.string().min(1).describe("Question text."),
  options: z
    .array(
      z.object({
        label: z.string().min(1),
        description: z.string().optional(),
      }),
    )
    .optional()
    .describe(
      "Concrete choices. The UI always adds a free-form \"Other\" answer, so never include " +
        "catch-all options like \"Other\", \"Custom\", or \"自己填写\"; omit options for a free-text-only question. " +
        "Put the recommended option first and suffix its label with \"(Recommended)\".",
    ),
  multi_select: z
    .boolean()
    .optional()
    .describe("Allow selecting multiple options; default false (single choice, mutually exclusive)."),
});

const askSchema = z.object({
  questions: z.array(questionSchema).min(1).max(4).describe("1-4 questions in one prompt."),
});

export const askUserQuestionTool: ToolDef<typeof askSchema> = {
  name: "ask_user_question",
  exposure: "direct",
  description:
    "Ask 1–4 structured questions (preference/authorization/acceptance). Use only for choices the user must make, not facts tools can check. " +
    "Every option question already has a built-in free-form \"Other\" answer in the UI: never add catch-all options like \"Other\", \"Custom\", or \"自己填写\". " +
    "Put the recommended option first and suffix its label with \"(Recommended)\". " +
    "Single-select is the default and mutually exclusive; set multi_select only when several choices apply. " +
    "Headless: pick a reasonable default and note it.",
  inputSchema: askSchema,
  permission: "read",
  permissionDomain: { kind: "content" },
  // User interaction is a sequential channel: two overlapping question
  // prompts race for the user's attention and the second answer can arrive
  // assuming a world the first answer already changed. Never overlap peers.
  mayOverlap: () => false,
  hasSideEffects: () => true,
  async execute(input, ctx) {
    if (!ctx.askUser) {
      return {
        content: "no interactive user channel in this session. Proceed with the most " + "reasonable default and document the assumption.",
        isError: true,
      };
    }
    const answers = await ctx.askUser({
      requestId: `q_${Math.random().toString(36).slice(2, 10)}`,
      questions: input.questions.map((q) => ({
        id: q.id,
        header: q.header,
        question: q.question,
        options: q.options,
        multiSelect: q.multi_select,
      })),
    });
    // Restate each question next to its answer: a bare `id: answer` loses the
    // link to what was asked once the call args scroll out of focus.
    const lines = input.questions.map((q) => {
      const a = answers[q.id];
      const rendered = Array.isArray(a) ? a.join(", ") : (a ?? "(no answer)");
      return `Q (${q.id}): ${q.question}\nA: ${rendered}`;
    });
    // Plain facts only. Behavioural notes here ("do not ask again") get
    // paraphrased back to the user ("已记录，无需再次提问") and show up in the
    // tool's rendered output; the tool description already covers re-asking.
    const allDeclined = input.questions.every((q) => {
      const a = answers[q.id];
      const v = Array.isArray(a) ? a.join("") : (a ?? "");
      return v === "" || /^\(no answer\)$|停止提问|^stop$/i.test(v.trim());
    });
    return {
      content: allDeclined ? `The user did not pick an answer:\n${lines.join("\n")}` : `User answers:\n${lines.join("\n")}`,
    };
  },
};

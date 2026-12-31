import { describe, expect, it } from "vitest";
import { buildAnswers, pickQuestionOption, updateQuestionFreeText, type QuestionDraft } from "../src/components/transcript/QuestionCard.js";

const empty: QuestionDraft = { answers: {}, freeText: {} };

describe("question card answer state", () => {
  it("keeps single-select option picks and the custom answer mutually exclusive", () => {
    const picked = pickQuestionOption(empty, "email", "用我的账号邮箱", false);
    expect(picked.answers.email).toBe("用我的账号邮箱");

    const typed = updateQuestionFreeText(picked, "email", "18800027379@qq.com", false);
    expect(typed.answers.email).toBe("");
    expect(typed.freeText.email).toBe("18800027379@qq.com");

    const repicked = pickQuestionOption(typed, "email", "用我的账号邮箱", false);
    expect(repicked.answers.email).toBe("用我的账号邮箱");
    expect(repicked.freeText.email).toBe("");

    const questions = [
      {
        id: "email",
        question: "收件邮箱",
        options: [{ label: "用我的账号邮箱" }, { label: "我自己填邮箱" }],
      },
    ];
    expect(buildAnswers(questions as never, typed.answers, typed.freeText)).toEqual({ email: "18800027379@qq.com" });
    expect(buildAnswers(questions as never, repicked.answers, repicked.freeText)).toEqual({ email: "用我的账号邮箱" });
  });

  it("appends a custom answer to multi-select labels instead of replacing them", () => {
    let draft: QuestionDraft = pickQuestionOption(empty, "files", "a.ts", true);
    draft = pickQuestionOption(draft, "files", "b.ts", true);
    draft = updateQuestionFreeText(draft, "files", "c.ts", true);
    expect(draft.answers.files).toEqual(["a.ts", "b.ts"]);
    const questions = [{ id: "files", question: "Pick files", multiSelect: true, options: [{ label: "a.ts" }, { label: "b.ts" }] }];
    expect(buildAnswers(questions as never, draft.answers, draft.freeText)).toEqual({ files: ["a.ts", "b.ts", "c.ts"] });

    const duplicate = updateQuestionFreeText(draft, "files", "a.ts", true);
    expect(buildAnswers(questions as never, duplicate.answers, duplicate.freeText)).toEqual({ files: ["a.ts", "b.ts"] });
  });
});

import { useState } from "react";

import type { QuestionAnswers } from "@codepilot/core";
import type { PendingQuestion } from "../../protocol/client.js";
import { t } from "../../i18n.js";
import { TrackRow } from "./Track.js";
import { CheckIcon, QuestionIcon } from "../Icons.js";

/** `ask_user_question` / `plan_done` as a one-card-at-a-time wizard: questions
 * stack badly in a long transcript, so only the current one occupies space;
 * answered steps stay reachable through the step strip. A custom answer is a
 * first-class option in the list — typing into it is what selects it. */
export function QuestionCard({
  req,
  onAnswer,
}: {
  req: PendingQuestion;
  onAnswer(answers: QuestionAnswers): void;
}): React.ReactElement {
  const [answers, setAnswers] = useState<QuestionAnswers>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});
  const [step, setStep] = useState(0);

  const questions = req.questions;
  const multi = questions.length > 1;
  const current = questions[Math.min(step, questions.length - 1)]!;

  const isAnswered = (id: string): boolean => {
    const v = answers[id];
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "string" && v !== "") return true;
    return (freeText[id] ?? "").trim() !== "";
  };

  const pick = (id: string, label: string, multiPick: boolean): void => {
    let singleSelected = false;
    setAnswers((prev) => {
      if (!multiPick) {
        // Single-select is a toggle too: clicking the already-selected option
        // clears it, so the user can undo a pick (and submit free text instead).
        singleSelected = prev[id] !== label;
        return prev[id] === label ? { ...prev, [id]: "" } : { ...prev, [id]: label };
      }
      const cur = prev[id];
      const list = Array.isArray(cur) ? cur : cur ? [cur] : [];
      return { ...prev, [id]: list.includes(label) ? list.filter((l) => l !== label) : [...list, label] };
    });
    // Wizard flow: a definite single-select pick on a preset option walks the
    // user forward on its own. Deselects, multi-selects and typed custom
    // answers all stay put — those are still-being-edited states. The beat of
    // delay lets the check mark land before the card swaps.
    if (singleSelected && !multiPick && step < questions.length - 1) {
      setTimeout(() => setStep((cur) => (cur === step ? cur + 1 : cur)), 180);
    }
  };
  const isPicked = (id: string, label: string): boolean => {
    const v = answers[id];
    return Array.isArray(v) ? v.includes(label) : v === label;
  };

  const submit = (): void => {
    // Free text wins for its question: the user typed it because no option fit.
    const merged: QuestionAnswers = { ...answers };
    for (const [id, text] of Object.entries(freeText)) {
      if (text.trim() !== "") merged[id] = text.trim();
    }
    // Drop deselected/empty answers so a cancelled single-select doesn't submit
    // an empty string as if it were a choice.
    for (const [id, v] of Object.entries(merged)) {
      if (v === "" || (Array.isArray(v) && v.length === 0)) delete merged[id];
    }
    onAnswer(merged);
  };

  const goNext = (): void => {
    if (step < questions.length - 1) setStep(step + 1);
    else submit();
  };

  const renderQuestion = (q: (typeof questions)[number]): React.ReactElement => {
    const options = q.options ?? [];
    const otherText = freeText[q.id] ?? "";
    const otherActive = otherText.trim() !== "";
    return (
      <div key={q.id}>
        {q.header && <div className="cp-eyebrow mb-1">{q.header}</div>}
        <div className="mb-2 select-text whitespace-pre-wrap text-[13px] text-[var(--color-ink)]">
          {q.question}
        </div>
        <div className="flex flex-col gap-1.5">
          {options.map((opt, i) => {
            const picked = isPicked(q.id, opt.label);
            const recommended =
              i === 0 || /\(recommended\)|（推荐）|推荐/i.test(opt.label);
            const cleanLabel = opt.label.replace(/\s*\(recommended\)\s*/i, "").replace(/（推荐）/g, "").trim();
            // The whole row is the click target (via keyboard too), so a
            // click anywhere on the option selects it — the checkbox/radio
            // is just an indicator, not the only hit area. A drag to select
            // text still works because that fires selectionchange, not click.
            const toggle = (): void => pick(q.id, opt.label, q.multiSelect === true);
            return (
              <div
                key={opt.label}
                role={q.multiSelect ? "checkbox" : "radio"}
                aria-checked={picked}
                tabIndex={0}
                onClick={toggle}
                onKeyDown={(e) => {
                  if (e.key === " " || e.key === "Enter") {
                    e.preventDefault();
                    toggle();
                  }
                }}
                className={`group flex cursor-pointer items-start gap-2.5 rounded-[10px] px-3 py-2 transition-colors ${
                  picked
                    ? "bg-[var(--color-surface-hover)]"
                    : "hover:bg-[var(--color-surface-hover)]"
                }`}
              >
                <span
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border ${
                    q.multiSelect ? "rounded-sm" : "rounded-full"
                  } ${
                    picked
                      ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
                      : "border-[var(--color-edge)] text-transparent group-hover:border-[var(--color-ink-dim)]"
                  }`}
                >
                  {picked && <CheckIcon className="h-3 w-3" />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {/* select-text so the user can copy the answer to search it */}
                    <span className="select-text text-left text-[13px] font-medium text-[var(--color-ink)]">
                      {cleanLabel}
                    </span>
                    {recommended && (
                      <span className="rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-px text-[11px] font-semibold text-[var(--color-ink-dim)]">
                        {t("Recommended")}
                      </span>
                    )}
                  </div>
                  {opt.description && (
                    <div className="mt-0.5 select-text whitespace-pre-wrap break-words text-[12px] leading-snug text-[var(--color-ink-dim)]">
                      {opt.description}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          {/* The custom answer is itself an option: typing selects it. For a
              single-select question a typed answer overrides the radio pick at
              submit time; for multi-select it rides along. */}
          <div
            className={`flex items-start gap-2.5 rounded-[10px] px-3 py-2 transition-colors ${
              otherActive
                ? "bg-[var(--color-surface-hover)]"
                : "bg-[var(--color-surface-sunken)]"
            }`}
          >
            <span
              className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border ${
                q.multiSelect ? "rounded-sm" : "rounded-full"
              } ${
                otherActive
                  ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
                  : "border-[var(--color-edge)] text-transparent"
              }`}
            >
              {otherActive && <CheckIcon className="h-3 w-3" />}
            </span>
            <input
              value={otherText}
              onChange={(e) => setFreeText((prev) => ({ ...prev, [q.id]: e.target.value }))}
              onKeyDown={(e) => {
                // IME composition (Chinese/Japanese input) uses Enter to
                // commit a candidate; that must not submit the answer.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") goNext();
              }}
              placeholder={t("Other — type your own answer")}
              className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--color-ink)] outline-none placeholder:text-[var(--color-ink-faint)]"
            />
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="animate-fade-in">
      <TrackRow glyph="◆" signal dash>
        <div className="flex items-center gap-2 py-1.5 text-[13px] font-semibold text-[var(--color-signal)]">
          <QuestionIcon className="h-3.5 w-3.5" />
          {t("The agent is asking")}
          {multi && (
            <span className="ml-auto flex items-center gap-1.5">
              {questions.map((q, i) => (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => setStep(i)}
                  title={q.header ?? q.question.slice(0, 40)}
                  aria-label={`${t("Question")} ${i + 1}`}
                  className={`h-2 w-2 rounded-full transition-colors ${
                    i === step
                      ? "bg-[var(--color-signal)]"
                      : isAnswered(q.id)
                        ? "bg-[var(--color-accent)]"
                        : "bg-[var(--color-edge)] hover:bg-[var(--color-ink-faint)]"
                  }`}
                />
              ))}
            </span>
          )}
        </div>
      </TrackRow>
      <TrackRow signal dash>
        <div className="py-1 pr-1">
          {renderQuestion(current)}
          <div className="flex items-center justify-end gap-2 py-2">
            {multi && step > 0 && (
              <button type="button" onClick={() => setStep(step - 1)} className="cp-btn-ghost">
                {t("Previous")}
              </button>
            )}
            <button type="button" onClick={() => onAnswer({})} title={t("Sending no answers is treated as 'not approved'")} className="cp-btn-ghost">
              {t("Skip")}
            </button>
            {multi && step < questions.length - 1 ? (
              <button type="button" onClick={goNext} className="cp-btn-primary">
                {t("Next")}
              </button>
            ) : (
              <button type="button" onClick={submit} className="cp-btn-primary">
                {t("Answer")}
              </button>
            )}
          </div>
        </div>
      </TrackRow>
    </div>
  );
}

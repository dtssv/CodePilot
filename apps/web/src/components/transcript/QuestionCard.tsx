import type { QuestionAnswers } from "@codepilot/core";
import { questionSourceCopy } from "@codepilot/ui-kit";
import { useState } from "react";
import { t } from "../../i18n.js";
import type { PendingQuestion } from "../../protocol/client.js";
import { CheckIcon, QuestionIcon } from "../Icons.js";
import { TrackRow } from "./Track.js";

type Question = PendingQuestion["questions"][number];
type QuestionOptionSpec = NonNullable<Question["options"]>[number];

export interface QuestionDraft {
  answers: QuestionAnswers;
  freeText: Record<string, string>;
}

export function isAnswered(answers: QuestionAnswers, freeText: Record<string, string>, id: string): boolean {
  const v = answers[id];
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string" && v !== "") return true;
  return (freeText[id] ?? "").trim() !== "";
}

function isPicked(answers: QuestionAnswers, id: string, label: string): boolean {
  const v = answers[id];
  return Array.isArray(v) ? v.includes(label) : v === label;
}

/** Single-select is strictly exclusive: choosing an option clears the typed
 * custom answer, and typing a custom answer clears the chosen option. */
export function pickQuestionOption(
  draft: QuestionDraft,
  id: string,
  label: string,
  multiPick: boolean,
): QuestionDraft & { singleSelected: boolean } {
  const cur = draft.answers[id];
  if (!multiPick) {
    const singleSelected = cur !== label;
    return {
      answers: { ...draft.answers, [id]: cur === label ? "" : label },
      freeText: { ...draft.freeText, [id]: "" },
      singleSelected,
    };
  }
  const list = Array.isArray(cur) ? cur : cur ? [cur] : [];
  return {
    answers: {
      ...draft.answers,
      [id]: list.includes(label) ? list.filter((l) => l !== label) : [...list, label],
    },
    freeText: draft.freeText,
    singleSelected: false,
  };
}

export function updateQuestionFreeText(
  draft: QuestionDraft,
  id: string,
  value: string,
  multiSelect: boolean,
): QuestionDraft {
  return {
    answers: multiSelect ? draft.answers : { ...draft.answers, [id]: "" },
    freeText: { ...draft.freeText, [id]: value },
  };
}

/** Merge option picks and the custom answer into the submitted map. A custom
 * answer is an alternative to single-select options; for multi-select it is
 * appended to the selected option labels. */
export function buildAnswers(
  questions: PendingQuestion["questions"],
  answers: QuestionAnswers,
  freeText: Record<string, string>,
): QuestionAnswers {
  const merged: QuestionAnswers = {};
  for (const q of questions) {
    const v = answers[q.id];
    const custom = (freeText[q.id] ?? "").trim();
    if (q.multiSelect === true) {
      const list = Array.isArray(v) ? v : typeof v === "string" && v !== "" ? [v] : [];
      const next = custom !== "" && !list.includes(custom) ? [...list, custom] : list;
      if (next.length > 0) merged[q.id] = next;
      continue;
    }
    if (custom !== "") merged[q.id] = custom;
    else if (typeof v === "string" && v !== "") merged[q.id] = v;
    else if (Array.isArray(v) && v.length > 0) merged[q.id] = v;
  }
  return merged;
}

function QuestionOption({
  question,
  option,
  index,
  picked,
  onPick,
}: {
  question: Question;
  option: QuestionOptionSpec;
  index: number;
  picked: boolean;
  onPick(id: string, label: string, multiPick: boolean): void;
}): React.ReactElement {
  const recommended = index === 0 || /\(recommended\)|（推荐）|推荐/i.test(option.label);
  const cleanLabel = option.label
    .replace(/\s*\(recommended\)\s*/i, "")
    .replace(/（推荐）/g, "")
    .trim();
  // The whole row is the click target (via keyboard too), so a
  // click anywhere on the option selects it — the checkbox/radio
  // is just an indicator, not the only hit area. A drag to select
  // text still works because that fires selectionchange, not click.
  const toggle = (): void => onPick(question.id, option.label, question.multiSelect === true);
  return (
    <div
      role={question.multiSelect ? "checkbox" : "radio"}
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
        picked ? "bg-[var(--color-surface-hover)]" : "hover:bg-[var(--color-surface-hover)]"
      }`}
    >
      <span
        className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border ${question.multiSelect ? "rounded-sm" : "rounded-full"} ${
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
          <span className="select-text text-left text-[13px] font-medium text-[var(--color-ink)]">{cleanLabel}</span>
          {recommended && (
            <span className="rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-px text-[11px] font-semibold text-[var(--color-ink-dim)]">
              {t("Recommended")}
            </span>
          )}
        </div>
        {option.description && (
          <div className="mt-0.5 select-text whitespace-pre-wrap break-words text-[12px] leading-snug text-[var(--color-ink-dim)]">{option.description}</div>
        )}
      </div>
    </div>
  );
}

function QuestionStep({
  question: q,
  answers,
  freeText,
  onPick,
  onFreeTextChange,
  onEnter,
}: {
  question: Question;
  answers: QuestionAnswers;
  freeText: Record<string, string>;
  onPick(id: string, label: string, multiPick: boolean): void;
  onFreeTextChange(id: string, value: string): void;
  onEnter(): void;
}): React.ReactElement {
  const options = q.options ?? [];
  const otherText = freeText[q.id] ?? "";
  const otherActive = otherText.trim() !== "";
  return (
    <div>
      {q.header && <div className="cp-eyebrow mb-1">{q.header}</div>}
      <div className="mb-2 select-text whitespace-pre-wrap text-[13px] text-[var(--color-ink)]">{q.question}</div>
      <div role={q.multiSelect ? "group" : "radiogroup"} aria-label={q.question} className="flex flex-col gap-1.5">
        {options.map((opt, i) => (
          <QuestionOption key={opt.label} question={q} option={opt} index={i} picked={isPicked(answers, q.id, opt.label)} onPick={onPick} />
        ))}
        {/* The custom answer is itself an option: typing selects it. For a
            single-select question a typed answer overrides the radio pick at
            submit time; for multi-select it rides along. */}
        <div
          className={`flex items-start gap-2.5 rounded-[10px] px-3 py-2 transition-colors ${
            otherActive ? "bg-[var(--color-surface-hover)]" : "bg-[var(--color-surface-sunken)]"
          }`}
        >
          <span
            className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border ${q.multiSelect ? "rounded-sm" : "rounded-full"} ${
              otherActive ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white" : "border-[var(--color-edge)] text-transparent"
            }`}
          >
            {otherActive && <CheckIcon className="h-3 w-3" />}
          </span>
          <input
            aria-label={t("Other — type your own answer")}
            value={otherText}
            onChange={(e) => onFreeTextChange(q.id, e.target.value)}
            onKeyDown={(e) => {
              // IME composition (Chinese/Japanese input) uses Enter to
              // commit a candidate; that must not submit the answer.
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") onEnter();
            }}
            placeholder={t("Other — type your own answer")}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--color-ink)] outline-none placeholder:text-[var(--color-ink-faint)]"
          />
        </div>
      </div>
    </div>
  );
}

function QuestionHeader({
  questions,
  step,
  answers,
  freeText,
  source,
  onSelectStep,
}: {
  questions: PendingQuestion["questions"];
  step: number;
  answers: QuestionAnswers;
  freeText: Record<string, string>;
  source: PendingQuestion["source"];
  onSelectStep(step: number): void;
}): React.ReactElement {
  const multi = questions.length > 1;
  return (
    <TrackRow glyph="◆" signal dash>
      <div className="flex items-center gap-2 py-1.5 text-[13px] font-semibold text-[var(--color-signal)]">
        <QuestionIcon className="h-3.5 w-3.5" />
        {questionSourceCopy(source)}
        {multi && (
          <span className="ml-auto flex items-center gap-1.5">
            {questions.map((q, i) => (
              <button
                key={q.id}
                type="button"
                onClick={() => onSelectStep(i)}
                title={q.header ?? q.question.slice(0, 40)}
                aria-label={`${t("Question")} ${i + 1}`}
                className={`h-2 w-2 rounded-full transition-colors ${
                  i === step
                    ? "bg-[var(--color-signal)]"
                    : isAnswered(answers, freeText, q.id)
                      ? "bg-[var(--color-accent)]"
                      : "bg-[var(--color-edge)] hover:bg-[var(--color-ink-faint)]"
                }`}
              />
            ))}
          </span>
        )}
      </div>
    </TrackRow>
  );
}

/** `ask_user_question` / `plan_done` as a one-card-at-a-time wizard: questions
 * stack badly in a long transcript, so only the current one occupies space;
 * answered steps stay reachable through the step strip. A custom answer is a
 * first-class option in the list — typing into it is what selects it. */
export function QuestionCard({ req, onAnswer }: { req: PendingQuestion; onAnswer(answers: QuestionAnswers): void }): React.ReactElement {
  const [answers, setAnswers] = useState<QuestionAnswers>({});
  const [freeText, setFreeText] = useState<Record<string, string>>({});
  const [step, setStep] = useState(0);

  const questions = req.questions;
  const multi = questions.length > 1;
  const current = questions[Math.min(step, questions.length - 1)]!;

  const pick = (id: string, label: string, multiPick: boolean): void => {
    // Single-select is a toggle too: clicking the already-selected option
    // clears it, so the user can undo a pick (and submit free text instead).
    const next = pickQuestionOption({ answers, freeText }, id, label, multiPick);
    setAnswers(next.answers);
    setFreeText(next.freeText);
    // Wizard flow: a definite single-select pick on a preset option walks the
    // user forward on its own. Deselects, multi-selects and typed custom
    // answers all stay put — those are still-being-edited states. The beat of
    // delay lets the check mark land before the card swaps.
    if (next.singleSelected && !multiPick && step < questions.length - 1) {
      setTimeout(() => setStep((cur) => (cur === step ? cur + 1 : cur)), 180);
    }
  };

  const changeFreeText = (id: string, value: string): void => {
    const q = questions.find((item) => item.id === id);
    const next = updateQuestionFreeText({ answers, freeText }, id, value, q?.multiSelect === true);
    setAnswers(next.answers);
    setFreeText(next.freeText);
  };

  const submit = (): void => {
    onAnswer(buildAnswers(questions, answers, freeText));
  };

  const goNext = (): void => {
    if (step < questions.length - 1) setStep(step + 1);
    else submit();
  };

  return (
    <div className="animate-fade-in" role="group" aria-label={questionSourceCopy(req.source)}>
      <QuestionHeader questions={questions} step={step} answers={answers} freeText={freeText} source={req.source} onSelectStep={setStep} />
      <TrackRow signal dash>
        <div className="py-1 pr-1">
          <QuestionStep
            question={current}
            answers={answers}
            freeText={freeText}
            onPick={pick}
            onFreeTextChange={changeFreeText}
            onEnter={goNext}
          />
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

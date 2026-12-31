/**
 * Structured question dialog (ask_user_question / plan_done).
 *
 * Walks the user through questions one at a time:
 * - questions WITH options — arrow-key / number-key selector; Space toggles
 *   entries when multiSelect is set; Enter confirms. `t` enters a custom
 *   answer (for multi-select it is appended to the checked options); Left
 *   returns to the previous question; Escape skips.
 * - questions WITHOUT options — free-text line input; Enter confirms.
 *
 * When the last question is answered, onDone(answers) fires with a map keyed
 * by question id (option label, list of labels, or free text).
 */

import type { QuestionAnswers, QuestionRequest, QuestionSpec } from "@codepilot/core";
import { questionSourceCopy } from "@codepilot/ui-kit";
import { Box, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { Text } from "./safeText.js";
import { color as palette } from "./theme.js";

export interface QuestionPromptProps {
  request: QuestionRequest;
  onDone: (answers: QuestionAnswers) => void;
}

export function QuestionPrompt(props: QuestionPromptProps): React.ReactElement {
  const { request, onDone } = props;
  const [qIdx, setQIdx] = React.useState(0);
  const answersRef = React.useRef<QuestionAnswers>({});

  const question: QuestionSpec | undefined = request.questions[qIdx];

  const advance = React.useCallback(
    (id: string, answer: string | string[]) => {
      answersRef.current = { ...answersRef.current, [id]: answer };
      if (qIdx + 1 >= request.questions.length) {
        onDone(answersRef.current);
      } else {
        setQIdx(qIdx + 1);
      }
    },
    [qIdx, request.questions.length, onDone],
  );
  const goBack = React.useCallback(() => {
    setQIdx((current) => Math.max(0, current - 1));
  }, []);
  const skip = React.useCallback(() => {
    onDone(answersRef.current);
  }, [onDone]);

  if (question === undefined) {
    // Shouldn't happen (parent unmounts us on done), but stay safe.
    return <Text dimColor>{t("(no question)")}</Text>;
  }

  const hasOptions = question.options !== undefined && question.options.length > 0;
  const multiSelect = question.multiSelect === true;
  const prior = answersRef.current[question.id];
  const onBack = qIdx > 0 ? goBack : undefined;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={palette.accent} paddingX={1}>
      <Text bold color={palette.accent}>
        ? {question.header ?? t("Question")}{" "}
        <Text dimColor>
          ({qIdx + 1}/{request.questions.length})
        </Text>
      </Text>
      {qIdx === 0 ? <Text dimColor>{questionSourceCopy(request.source)}</Text> : null}
      <Text>{question.question}</Text>
      {question.warning ? (
        <Box marginTop={1}>
          <Text color={palette.warn} bold>
            {question.warning}
          </Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        {hasOptions ? (
          <OptionPicker
            key={question.id}
            options={question.options!}
            multiSelect={multiSelect}
            initialValue={prior}
            onPick={(answer) => advance(question.id, answer)}
            onBack={onBack}
            onSkip={skip}
          />
        ) : (
          <FreeTextInput
            key={`${question.id}-text`}
            initialValue={typeof prior === "string" ? prior : ""}
            onSubmit={(text) => advance(question.id, text)}
            onBack={onBack}
            onSkip={skip}
          />
        )}
      </Box>
    </Box>
  );
}

interface OptionPickerProps {
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
  initialValue?: string | string[] | undefined;
  onPick: (answer: string | string[]) => void;
  onBack?: (() => void) | undefined;
  onSkip: () => void;
}

function OptionPicker(props: OptionPickerProps): React.ReactElement {
  const { options, multiSelect, initialValue, onPick, onBack, onSkip } = props;
  const optionLabels = new Set(options.map((o) => o.label));
  const initialList = Array.isArray(initialValue) ? initialValue : typeof initialValue === "string" && initialValue !== "" ? [initialValue] : [];
  const initialCustom = initialList.find((value) => !optionLabels.has(value)) ?? "";
  const initialChecked = new Set<number>();
  options.forEach((opt, i) => {
    if (initialList.includes(opt.label)) initialChecked.add(i);
  });
  const firstSelectedIndex = options.findIndex((opt) => initialList.includes(opt.label));
  const [cursor, setCursor] = React.useState(firstSelectedIndex >= 0 ? firstSelectedIndex : 0);
  const [checked, setChecked] = React.useState<Set<number>>(initialChecked);
  const [typing, setTyping] = React.useState(!multiSelect && initialCustom !== "");
  const [custom, setCustom] = React.useState(initialCustom);

  useInput(
    (input, key) => {
      if (typing) {
        if (key.escape) {
          setTyping(false);
          setCustom("");
          return;
        }
        if (key.return) {
          const text = custom.trim();
          if (text.length === 0) return;
          if (multiSelect) {
            const picked = options.filter((_, i) => checked.has(i)).map((o) => o.label);
            onPick(picked.includes(text) ? picked : [...picked, text]);
          } else {
            onPick(text);
          }
          return;
        }
        if (key.backspace || key.delete) {
          setCustom((value) => value.slice(0, -1));
          return;
        }
        if (input.length > 0 && !key.ctrl && !key.meta) {
          setCustom((value) => value + input);
        }
        return;
      }
      if (options.length === 0) return;
      if (key.upArrow) {
        setCursor((i) => (i - 1 + options.length) % options.length);
        return;
      }
      if (key.downArrow) {
        setCursor((i) => (i + 1) % options.length);
        return;
      }
      if (key.leftArrow && onBack) {
        onBack();
        return;
      }
      if (key.escape) {
        onSkip();
        return;
      }
      // Number keys 1-9 jump directly to an option (single-select picks it,
      // multi-select toggles it).
      const n = Number.parseInt(input, 10);
      if (!Number.isNaN(n) && n >= 1 && n <= options.length && String(n) === input) {
        if (multiSelect) {
          toggle(n - 1);
        } else {
          onPick(options[n - 1]!.label);
        }
        return;
      }
      // `t` escapes to a free-text answer; for multi-select the custom text is
      // appended to the toggled option labels.
      if (input === "t" || input === "T") {
        setTyping(true);
        return;
      }
      if (key.return) {
        if (multiSelect) {
          const picked = options.filter((_, i) => checked.has(i)).map((o) => o.label);
          const text = custom.trim();
          if (text !== "" && !picked.includes(text)) picked.push(text);
          if (picked.length === 0) {
            // Nothing checked — treat Enter as toggling the cursor row so the
            // user can't submit an empty selection by accident.
            toggle(cursor);
            return;
          }
          onPick(picked);
        } else {
          const opt = options[Math.min(cursor, options.length - 1)];
          if (opt) onPick(opt.label);
        }
        return;
      }
      if (input === " " && multiSelect) {
        toggle(cursor);
        return;
      }
    },
    { isActive: true },
  );

  function toggle(i: number): void {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }

  return (
    <Box flexDirection="column">
      {options.map((opt, i) => {
        const selected = i === cursor;
        const mark = multiSelect ? (checked.has(i) ? "[x] " : "[ ] ") : "";
        return (
          <Text key={opt.label} inverse={selected && !multiSelect}>
            {selected ? "› " : "  "}
            {mark}
            {i + 1}. {opt.label}
            {opt.description !== undefined ? <Text dimColor> — {opt.description}</Text> : null}
          </Text>
        );
      })}
      {typing ? (
        <Box marginTop={1} flexDirection="column">
          <Text>› {custom.length === 0 ? <Text dimColor>{t("(type your answer)")}</Text> : custom}</Text>
          <Text dimColor>{t("Enter submit · Esc cancel")}</Text>
        </Box>
      ) : (
        <Text dimColor>
          {multiSelect ? t("↑↓ move · Space toggle · Enter confirm · t custom · Esc skip") : t("↑↓ select · 1-9 jump · t type · Enter confirm · Esc skip")}
        </Text>
      )}
      {onBack && !typing ? <Text dimColor>{t("← previous question")}</Text> : null}
    </Box>
  );
}

interface FreeTextInputProps {
  initialValue?: string | undefined;
  onSubmit: (text: string) => void;
  onBack?: (() => void) | undefined;
  onSkip: () => void;
}

function FreeTextInput(props: FreeTextInputProps): React.ReactElement {
  const { initialValue, onSubmit, onBack, onSkip } = props;
  const [value, setValue] = React.useState(initialValue ?? "");
  const valueRef = React.useRef(initialValue ?? "");
  const updateValue = React.useCallback((next: (prev: string) => string) => {
    valueRef.current = next(valueRef.current);
    setValue(valueRef.current);
  }, []);

  useInput(
    (input, key) => {
      if (key.leftArrow && onBack) {
        onBack();
        return;
      }
      if (key.escape) {
        onSkip();
        return;
      }
      if (key.return) {
        const text = valueRef.current.trim();
        if (text.length === 0) return;
        onSubmit(text);
        return;
      }
      if (key.backspace || key.delete) {
        updateValue((s) => s.slice(0, -1));
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        updateValue((s) => s + input);
      }
    },
    { isActive: true },
  );

  return (
    <Box flexDirection="column">
      <Text>› {value.length === 0 ? <Text dimColor>{t("(type your answer)")}</Text> : value}</Text>
      <Text dimColor>{t("Enter submit")}</Text>
      <Text dimColor>{onBack ? t("← previous question · Esc skip") : t("Esc skip")}</Text>
    </Box>
  );
}

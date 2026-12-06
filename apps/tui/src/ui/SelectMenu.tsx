/**
 * Generic ↑/↓ + Enter picker used by /mode, /agent, /provider, /resume, etc.
 */
import React from "react";
import { Box, useInput } from "ink";
import { Text } from "./safeText.js";
import { color as palette } from "./theme.js";
import { isCancel } from "./keys.js";

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
}

/** Extra keybinding inside the menu: fires on the highlighted value and is
 * shown in the footer hint. `input`/`ctrl` describe the keystroke exactly as
 * ink delivers it. */
export interface SelectAction {
  input: string;
  ctrl?: boolean;
  hint: string;
  run: (value: string) => void;
}

export interface SelectMenuSearch {
  query: string;
  onQuery: (q: string) => void;
  placeholder?: string;
}

export interface SelectMenuProps {
  title: string;
  options: readonly SelectOption[];
 /** Currently active value (shown with *). */
  current?: string;
  emptyText?: string;
  actions?: readonly SelectAction[];
 /** When present, printable keystrokes edit the query instead of triggering
  * digit-select; filtering itself is the caller's job (controlled). */
  search?: SelectMenuSearch;
  onPick: (value: string) => void;
  onCancel: () => void;
}

export function SelectMenu(props: SelectMenuProps): React.ReactElement {
  const { title, options, current, emptyText, actions, search, onPick, onCancel } = props;
  const initial = Math.max(
    0,
    options.findIndex((o) => o.value === current),
  );
  const [cursor, setCursor] = React.useState(initial < 0 ? 0 : initial);

  useInput((input, key) => {
    if (isCancel(input, key)) {
      onCancel();
      return;
    }
    if (options.length === 0) return;
    if (key.upArrow || (key.ctrl && input === "p")) {
      setCursor((i) => (i - 1 + options.length) % options.length);
      return;
    }
    if (key.downArrow || (key.ctrl && input === "n")) {
      setCursor((i) => (i + 1) % options.length);
      return;
    }
    if (search) {
      if (key.backspace || key.delete) {
        if (search.query) search.onQuery(search.query.slice(0, -1));
        return;
      }
      // Bare printable characters (space included) extend the query; control
      // chords reach navigation/actions, and control bytes like \r or \t
      // must never land in the query — enter still picks.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: excluding control bytes from query input is the purpose
      if (!key.ctrl && !key.meta && input.length >= 1 && !/[\x00-\x1f\x7f]/.test(input)) {
        search.onQuery(search.query + input);
        return;
      }
    }
    const n = Number.parseInt(input, 10);
    if (!Number.isNaN(n) && n >= 1 && n <= options.length && String(n) === input && !search) {
      onPick(options[n - 1]!.value);
      return;
    }
    if (key.return) {
      const opt = options[Math.min(cursor, options.length - 1)];
      if (opt) onPick(opt.value);
      return;
    }
    if (actions) {
      const hit = actions.find((a) => input === a.input && Boolean(key.ctrl) === Boolean(a.ctrl));
      if (hit) {
        const opt = options[Math.min(cursor, options.length - 1)];
        if (opt) hit.run(opt.value);
      }
    }
  });

  const window = 14;
  const start = Math.max(
    0,
    Math.min(cursor - Math.floor(window / 2), options.length - window),
  );
  const end = Math.min(options.length, start + window);
  const visible = options.slice(start, end);

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={palette.accent} paddingX={1}>
      <Box>
        <Text bold color={palette.accent}>
          {title}{" "}
        </Text>
        <Box flexGrow={1} />
        <Text dimColor>
          ↑↓ · ↵{actions?.length ? ` · ${actions.map((a) => a.hint).join(" · ")}` : ""} · Esc
        </Text>
      </Box>
      {search ? (
        <Box>
          <Text color={palette.accent}>{"/ "}</Text>
          <Text>{search.query}</Text>
          <Text dimColor>{search.query ? "" : (search.placeholder ?? "type to filter…")}</Text>
        </Box>
      ) : null}
      {options.length === 0 ? (
        <Box marginTop={1}>
          <Text dimColor>{emptyText ?? "Nothing to choose."}</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {visible.map((opt, vi) => {
            const i = start + vi;
            const selected = i === cursor;
            const active = opt.value === current;
            return (
              <Text
                key={opt.value}
                backgroundColor={selected ? palette.selection : undefined}
                color={active && !selected ? palette.add : undefined}
              >
                {selected ? "▶ " : "  "}
                {active ? "* " : "  "}
                {opt.label}
                {opt.description ? <Text dimColor> — {opt.description}</Text> : null}
              </Text>
            );
          })}
          {options.length > window ? (
            <Text dimColor>
              {"  "}… {cursor + 1}/{options.length}
            </Text>
          ) : null}
        </Box>
      )}
    </Box>
  );
}

/** Single-line free-text prompt (e.g. /goal objective). */
export function TextPrompt(props: {
  title: string;
  placeholder?: string;
  /** Pre-filled text (rename opens with the current name). The editor is
   * append-only, so the insertion point inherently sits after the text. */
  initialValue?: string;
  /** Submit even when the text is empty — empty is meaningful for clearing
   * flows (e.g. removing a session's custom name). */
  allowEmptySubmit?: boolean;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}): React.ReactElement {
  const { title, placeholder, initialValue, allowEmptySubmit, onSubmit, onCancel } = props;
  const [value, setValue] = React.useState(initialValue ?? "");

  useInput((input, key) => {
    if (isCancel(input, key)) {
      onCancel();
      return;
    }
    if (key.return) {
      const text = value.trim();
      if (text.length === 0 && !allowEmptySubmit) return;
      onSubmit(text);
      return;
    }
    if (key.backspace || key.delete) {
      if (value.length > 0) setValue(value.slice(0, -1));
      return;
    }
    if (input.length > 0 && !key.ctrl && !key.meta) setValue(value + input);
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={palette.accent} paddingX={1}>
      <Box>
        <Text bold color={palette.accent}>
          {title}{" "}
        </Text>
        <Box flexGrow={1} />
        <Text dimColor>↵ submit · Esc cancel</Text>
      </Box>
      <Box marginTop={1}>
        <Text>
          › {value.length === 0 ? <Text dimColor>{placeholder ?? ""}</Text> : value}
        </Text>
      </Box>
    </Box>
  );
}

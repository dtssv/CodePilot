// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Multi-line input box with command palette, history search and @file
 * completion. Owns three mutually-exclusive menus (palette / history /
 * @file) and is the only place that interprets keys. Key map: Enter submit
 * (or accept highlighted menu entry); Shift+Enter or `\`+Enter newline;
 * Ctrl+K toggle palette; `/` at col 0 open palette with the rest as query;
 * Ctrl+R reverse history search (again cycles); Ctrl+Q queue while busy;
 * Up/Down move between lines, then history (menus closed) or menu nav;
 * Tab complete; Esc close menu; Ctrl+G edit in $VISUAL/$EDITOR;
 * Ctrl+C cancel/exit. Line editing:
 * ←/→, Ctrl+A/E, Alt+B/F, Ctrl+W, Ctrl+U. With `vimMode`, Esc enters
 * normal mode (see lineEditor.ts).
 */

import { Box, type DOMElement, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { CommandPalette, paletteState, paletteWindow } from "./CommandPalette.js";
import { type CaretLocator, setCaretRegion } from "./caret.js";
import type { CommandInfo } from "./commands.js";
import { HistorySearch } from "./HistorySearch.js";
import { type HistoryEntry, loadHistory, searchHistory } from "./history.js";
import { deriveFileCompletion, handleInputBoxInput, type InputBoxKeyContext, type Menu } from "./inputBoxKeys.js";
import { shouldPushUndoSnapshot, typingChainContinues } from "./inputUndo.js";
import { type EditState, initialVim, type VimState } from "./lineEditor.js";
import { tabCompleteCommand } from "./palette.js";
import { Text } from "./safeText.js";
import { textWidth } from "./textWidth.js";
import { color as palette } from "./theme.js";

export interface InputBoxProps {
  /** Staged clipboard images count — rendered as a hint chip when nonzero. */
  imageCount?: number;
  /** Paste-trigger: read the system clipboard image, stage its bytes, and
   * return the `[image #N]` token to insert at the cursor — null when the
   * clipboard has no image. Tokens live in the text itself, so ordinary
   * editing (backspace, undo) is the discard path. */
  onPasteImage?: () => string | null;
  /** Bracketed-paste payload handler: returns the collapse token to insert
   * for large/multiline pastes, or null to insert the content inline. */
  onPasteText?: (content: string) => string | null;
  value: string;
  onChange: (next: string) => void;
  /** Second arg names the busy-input lane: Enter steers; Ctrl+Q queues. */
  onSubmit: (text: string, delivery?: "auto" | "queue" | "steer" | "interrupt") => void;
  onCancel: () => void;
  /** When true, input is disabled (e.g. waiting for permission). Busy runs
   * stay editable so the user can queue or inject. */
  disabled?: boolean;
  /** When true, Enter injects / Ctrl+Q queues (composer stays enabled). */
  busy?: boolean;
  placeholder?: string;
  /** Hint shown below the box. */
  hint?: string;
  /** Working directory, for @file completion. */
  cwd?: string;
  /** Slash commands, for the palette. */
  commands?: readonly CommandInfo[];
  /** Path of the history file (defaults to ~/.codepilot/tui-history.jsonl).
   * Overridable for tests; pass null to disable persistence. */
  historyPath?: string | null;
  /** vim key bindings (insert / normal mode). */
  vimMode?: boolean;
  /** Surface a one-line notice (e.g. the external editor failed). */
  onNotice?: (text: string) => void;
  /** When the queue is non-empty, Up on the first input line calls this to pop
   * the newest queued follow-up; the returned text is pulled back into the
   * composer (ahead of any draft) instead of browsing history. Return
   * `undefined` to fall through to normal history navigation. */
  onTakeBackQueued?: () => string | undefined;
  /** Number of server-queued follow-ups — surfaced as a footer chip so the
   * queue is visible even when the dock above is scrolled off. */
  queueCount?: number;
}

function useInputBoxEditing(value: string, onChange: (next: string) => void, historyPath: string | null | undefined, vimMode: boolean) {
  // ---- cursor + vim state --------------------------------------------------
  // `value` is owned by the parent. When it changes from outside (history,
  // palette, submit) the cursor jumps to the end.
  const [cursorPos, setCursorPos] = React.useState(value.length);
  const emittedRef = React.useRef(value);
  const cursor = value === emittedRef.current ? Math.min(cursorPos, value.length) : value.length;
  const [vim, setVim] = React.useState<VimState>(initialVim);
  const normal = vimMode && vim.mode === "normal";
  // Undo: snapshots of prior {value, cursor}
  // pushed before mutations. Typing coalesces per word — whitespace or a
  // broken chain pushes, same-word chars don't — so one undo removes one
  // word, not one keystroke; every other mutation is atomic.
  const undoRef = React.useRef<Array<{ value: string; cursor: number }>>([]);
  const lastTypeRef = React.useRef(false);
  const apply = React.useCallback(
    (next: EditState, typed?: string) => {
      if (next.value !== value) {
        if (shouldPushUndoSnapshot(typed, lastTypeRef.current)) {
          undoRef.current.push({ value, cursor });
          if (undoRef.current.length > 200) undoRef.current.shift();
        }
        lastTypeRef.current = typingChainContinues(typed);
      }
      emittedRef.current = next.value;
      setCursorPos(next.cursor);
      if (next.value !== value) onChange(next.value);
    },
    [value, cursor, onChange],
  );
  const undo = React.useCallback(() => {
    const snap = undoRef.current.pop();
    if (!snap) return;
    lastTypeRef.current = false;
    emittedRef.current = snap.value;
    setCursorPos(snap.cursor);
    if (snap.value !== value) onChange(snap.value);
  }, [value, onChange]);

  // ---- persistent history -------------------------------------------------
  const historyRef = React.useRef<HistoryEntry[] | null>(null);
  if (historyRef.current === null) {
    historyRef.current = historyPath === null ? [] : loadHistory(historyPath ?? undefined);
  }
  const histNavIdxRef = React.useRef<number>(-1);
  const draftRef = React.useRef<string>("");
  return {
    cursor,
    vim,
    setVim,
    normal,
    undoRef,
    lastTypeRef,
    apply,
    undo,
    historyRef,
    histNavIdxRef,
    draftRef,
  };
}

function useInputBoxMenu({
  value,
  cwd,
  commands,
  onChange,
  onSubmit,
  apply,
  historyRef,
}: {
  value: string;
  cwd: string | undefined;
  commands: readonly CommandInfo[] | undefined;
  onChange: (next: string) => void;
  onSubmit: (text: string, delivery?: "auto" | "queue" | "steer" | "interrupt") => void;
  apply: (next: EditState, typed?: string) => void;
  historyRef: React.MutableRefObject<HistoryEntry[] | null>;
}) {
  const [menu, setMenu] = React.useState<Menu | null>(null);

  // Auto-open the palette when the input starts with `/`. The fuzzy query is
  // the first whitespace-delimited token after the sigil; anything beyond
  // (already-typed args) doesn't narrow the list.
  // biome-ignore lint/correctness/useExhaustiveDependencies: palette opening keys on value and the current menu shape
  React.useEffect(() => {
    if (menu?.kind === "palette") {
      const q = value.startsWith("/") ? (value.slice(1).split(/\s/)[0] ?? "") : "";
      // A refined query re-ranks the list, so the highlight must follow the new
      // best match instead of pointing at whatever row sat at the old index.
      if (q !== menu.query) setMenu({ ...menu, query: q, selected: 0 });
      return;
    }
    if (
      menu === null &&
      value.startsWith("/") &&
      !value.includes("\n") &&
      !value.includes(" ") && // args typed → palette's job is done
      commands !== undefined
    ) {
      setMenu({
        kind: "palette",
        query: value.slice(1),
        selected: 0,
        priorValue: value,
      });
    }
  }, [value]);

  const fileCompletion = menu === null || menu.kind === "files" ? deriveFileCompletion(value, cwd) : null;

  // -------------------------------------------------------------------------
  // Menu helpers
  // -------------------------------------------------------------------------
  const closeMenu = React.useCallback(
    (restorePrior: boolean) => {
      // Never call onChange inside a setState updater — that updates App
      // while InputBox is still reconciling and triggers the React warning.
      setMenu((m) => {
        if (m !== null && restorePrior && "priorValue" in m) {
          const prior = m.priorValue;
          queueMicrotask(() => onChange(prior));
        }
        return null;
      });
    },
    [onChange],
  );

  const acceptPalette = React.useCallback(
    (m: Extract<Menu, { kind: "palette" }>) => {
      if (!commands) return;
      const { filtered, selected } = paletteState(commands, m.query, m.selected);
      const cmd = filtered[selected];
      if (!cmd) return;
      setMenu(null);
      // Optional args `[…]` or no args → run immediately (e.g. /model, /connect).
      // Required args `<…>` → leave a trailing space for the user to type.
      const optionalOrNone = !cmd.args || cmd.args.trimStart().startsWith("[");
      if (optionalOrNone) {
        queueMicrotask(() => onSubmit(`/${cmd.name}`));
      } else {
        queueMicrotask(() => onChange(`/${cmd.name} `));
      }
    },
    [commands, onChange, onSubmit],
  );

  /** Tab: fill `/name` into the input without executing. */
  const completePalette = React.useCallback(
    (m: Extract<Menu, { kind: "palette" }>) => {
      if (!commands) return;
      const result = tabCompleteCommand(commands, m.query, m.selected);
      if (!result) return;
      onChange(result.nextInput);
      if (result.closePalette) {
        setMenu(null);
      } else {
        const nextQuery = result.nextInput.startsWith("/") ? (result.nextInput.slice(1).split(/\s/)[0] ?? "") : result.nextInput;
        setMenu({
          ...m,
          query: nextQuery,
          selected: result.nextSelected,
        });
      }
    },
    [commands, onChange],
  );

  const acceptHistory = React.useCallback(
    (m: Extract<Menu, { kind: "history" }>) => {
      const entries = historyRef.current ?? [];
      const matches = searchHistory(entries, m.query, 50);
      const hit = matches[Math.min(m.selected, matches.length - 1)];
      // The refill is an edit, not a navigation: route it through apply so the
      // pre-refill content lands on the undo stack as one atomic snapshot —
      // a single undo after accepting returns to whatever was typed before.
      if (hit) apply({ value: hit.text, cursor: hit.text.length });
      setMenu(null);
    },
    [apply, historyRef.current],
  );

  const acceptFile = React.useCallback(
    (m: Extract<Menu, { kind: "files" }>) => {
      const candidate = m.candidates[Math.min(m.selected, m.candidates.length - 1)];
      if (candidate === undefined) return;
      const before = value.slice(0, m.start);
      let insertion = `@${candidate}`;
      insertion += candidate.endsWith("/") ? "" : " ";
      onChange(before + insertion);
      setMenu(null);
    },
    [value, onChange],
  );

  // Keep the @file menu in sync with the input. Opens when an @token appears,
  // refreshes candidates when the token changes, closes when the token is gone.
  // Guarded on token/menu.kind (not the candidates array) so it only fires on a
  // real change: deriveFileCompletion returns a fresh candidates array every
  // render, so depending on it would re-open the menu each render.
  // biome-ignore lint/correctness/useExhaustiveDependencies: candidate sync is keyed by token and menu kind only
  React.useEffect(() => {
    if (fileCompletion) {
      if (menu === null || (menu.kind === "files" && menu.token !== fileCompletion.token)) {
        setMenu({
          kind: "files",
          start: fileCompletion.start,
          token: fileCompletion.token,
          candidates: fileCompletion.candidates,
          selected: 0,
        });
      }
    } else if (menu?.kind === "files") {
      setMenu(null);
    }
  }, [fileCompletion?.token, menu?.kind]);

  return {
    menu,
    setMenu,
    fileCompletion,
    closeMenu,
    acceptPalette,
    completePalette,
    acceptHistory,
    acceptFile,
  };
}

function InputBoxOverlays({
  menu,
  commands,
  historyRef,
}: {
  menu: Menu | null;
  commands: readonly CommandInfo[] | undefined;
  historyRef: React.MutableRefObject<HistoryEntry[] | null>;
}): React.ReactElement {
  return (
    <>
      {menu?.kind === "palette" && commands ? <CommandPalette query={menu.query} commands={commands} selected={menu.selected} /> : null}
      {menu?.kind === "history" ? <HistorySearch query={menu.query} entries={historyRef.current ?? []} selected={menu.selected} /> : null}
      {menu?.kind === "files"
        ? (() => {
            const total = menu.candidates.length;
            const { start, end } = paletteWindow(total, menu.selected, 8);
            const windowed = menu.candidates.slice(start, end);
            const hiddenAbove = start;
            const hiddenBelow = total - end;
            return (
              <Box flexDirection="column" marginBottom={0} paddingLeft={2}>
                <Text dimColor>{t("files — ↑↓ select · ↵/⇥ accept · esc dismiss")}</Text>
                {hiddenAbove > 0 ? <Text dimColor>{" "}{t("↑ {n} more", { n: String(hiddenAbove) })}</Text> : null}
                {windowed.map((c, i) => {
                  const idx = start + i;
                  return (
                    <Text key={c} color={idx === menu.selected ? palette.accent : undefined} bold={idx === menu.selected}>
                      {idx === menu.selected ? "▸ " : "  "}@{c}
                    </Text>
                  );
                })}
                {hiddenBelow > 0 ? <Text dimColor>{" "}{t("↓ {n} more", { n: String(hiddenBelow) })}</Text> : null}
              </Box>
            );
          })()
        : null}
    </>
  );
}

function InputBoxLines({
  lines,
  cursor,
  disabled,
  showPlaceholder,
  placeholder,
  attachText,
}: {
  lines: string[];
  cursor: number;
  disabled: boolean | undefined;
  showPlaceholder: boolean;
  placeholder: string | undefined;
  attachText: (node: DOMElement | null) => void;
}): React.ReactElement {
  return (
    <Box ref={attachText} flexDirection="column">
      {showPlaceholder ? (
        <Text dimColor>{placeholder ?? t("Type a message. / for commands, @ for files, Ctrl+R history.")}</Text>
      ) : (
        (() => {
          let offset = 0;
          return lines.map((line, i) => {
            const start = offset;
            offset += line.length + 1;
            const col = cursor - start;
            const here = !disabled && col >= 0 && col <= line.length;
            return (
              <Text key={`l-${i}`}>
                <Text color={palette.accent}>{i === 0 ? "› " : "  "}</Text>
                {here ? (
                  <>
                    {line.slice(0, col)}
                    <Text inverse>{line[col] ?? " "}</Text>
                    {line.slice(col + 1)}
                  </>
                ) : line.length === 0 ? (
                  " "
                ) : (
                  line
                )}
              </Text>
            );
          });
        })()
      )}
    </Box>
  );
}

function InputBoxFooter({
  vimMode,
  normal,
  imageCount,
  hint,
  busy,
  queueCount,
}: {
  vimMode: boolean;
  normal: boolean;
  imageCount: number | undefined;
  hint: string | undefined;
  busy: boolean;
  queueCount: number | undefined;
}): React.ReactElement {
  return (
    <Box justifyContent="space-between">
      <Text dimColor wrap="truncate-end">
        {vimMode ? (normal ? "-- NORMAL -- " : "-- INSERT -- ") : ""}
        {(imageCount ?? 0) > 0 ? `[${imageCount} image${imageCount === 1 ? "" : "s"} staged] ` : ""}
        {hint ?? (busy ? "↵ steer · ^Q queue · ↑ take back · ^C stop" : "↵ send · ^J newline · / commands · @ files · ^R history")}
      </Text>
      {(queueCount ?? 0) > 0 || vimMode ? (
        <Text wrap="truncate-end">
          {(queueCount ?? 0) > 0 ? (
            <Text color={palette.info} bold>
              {queueCount} queued
            </Text>
          ) : null}
          {(queueCount ?? 0) > 0 && vimMode ? <Text dimColor> · </Text> : null}
          {vimMode ? <Text dimColor>vim</Text> : null}
        </Text>
      ) : null}
    </Box>
  );
}

export function InputBox(props: InputBoxProps): React.ReactElement {
  const {
    value,
    onChange,
    onSubmit,
    onCancel,
    disabled,
    busy = false,
    placeholder,
    hint,
    cwd,
    commands,
    historyPath,
    vimMode = false,
    onNotice,
    onTakeBackQueued,
  } = props;

  const { cursor, vim, setVim, normal, undoRef, lastTypeRef, apply, undo, historyRef, histNavIdxRef, draftRef } = useInputBoxEditing(
    value,
    onChange,
    historyPath,
    vimMode,
  );

  const { menu, setMenu, closeMenu, acceptPalette, completePalette, acceptHistory, acceptFile } = useInputBoxMenu({
    value,
    cwd,
    commands,
    onChange,
    onSubmit,
    apply,
    historyRef,
  });

  /** The text block the caret lives in; its lay-out position anchors the cursor. */
  const textRef = React.useRef<DOMElement | null>(null);
  // Read through a ref so the attach callback can stay identity-stable while
  // still seeing this render's cursor.
  const caretLocateRef = React.useRef<CaretLocator>(() => null);
  // Declared from the ref callback: it runs on every commit, before the frame
  // is written, so the caret never parks on the previous frame's geometry.
  const attachText = React.useCallback((node: DOMElement | null): void => {
    textRef.current = node;
    // Delegate through the ref: the attach callback runs once at mount, while
    // the locator is rebuilt on every render to follow the cursor.
    setCaretRegion(node, (width, height) => caretLocateRef.current(width, height));
  }, []);
  /** Cells the per-line prefix (`› `) takes before the text starts. */
  const PREFIX_WIDTH = 2;

  const keyCtx: InputBoxKeyContext = {
    value,
    cursor,
    disabled,
    busy,
    vimMode,
    normal,
    vim,
    menu,
    commands,
    cwd,
    historyPath,
    onCancel,
    onChange,
    onSubmit,
    onNotice,
    onTakeBackQueued,
    onPasteText: props.onPasteText,
    onPasteImage: props.onPasteImage,
    setMenu,
    setVim,
    apply,
    undo,
    closeMenu,
    acceptPalette,
    completePalette,
    acceptHistory,
    acceptFile,
    historyRef,
    histNavIdxRef,
    draftRef,
    undoRef,
    lastTypeRef,
  };

  // -------------------------------------------------------------------------
  // Keys
  // -------------------------------------------------------------------------
  useInput((input, key) => handleInputBoxInput(keyCtx, input, key), {
    isActive: true,
  });

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  const lines = value.split("\n");
  const showPlaceholder = value.length === 0;

  // Where the caret sits inside the text block, in cells relative to its
  // top-left. The prefix and the line are one text run, so wrapping counts the
  // prefix's cells too: a long line starts its continuation at the block's left
  // edge, not after the prefix. The column therefore folds against the full
  // width before it can be turned into a screen cell.
  const caretLocate = React.useCallback(
    (width: number): { line: number; col: number } | null => {
      if (disabled) return null;
      // The placeholder prints without the prompt prefix, so the caret sits at
      // the block's left edge. This is the state while the first character of a
      // composition is still uncommitted, so getting it right matters.
      if (showPlaceholder) return { line: 0, col: 0 };
      const avail = Math.max(1, width);
      let rest = cursor;
      for (let i = 0; i < lines.length; i++) {
        const len = lines[i]!.length;
        if (rest <= len || i === lines.length - 1) {
          const used = PREFIX_WIDTH + textWidth(lines[i]!.slice(0, Math.max(0, rest)));
          return { line: i + Math.floor(used / avail), col: used % avail };
        }
        rest -= len + 1;
      }
      return { line: lines.length - 1, col: PREFIX_WIDTH % avail };
    },
    [cursor, disabled, lines, showPlaceholder],
  );
  caretLocateRef.current = caretLocate;

  return (
    <Box flexDirection="column">
      <InputBoxOverlays menu={menu} commands={commands} historyRef={historyRef} />

      <Box flexDirection="column" borderStyle="round" borderColor={disabled ? palette.edge : busy ? palette.warn : palette.borderFocus} paddingX={1}>
        <InputBoxLines lines={lines} cursor={cursor} disabled={disabled} showPlaceholder={showPlaceholder} placeholder={placeholder} attachText={attachText} />
        <InputBoxFooter vimMode={vimMode} normal={normal} imageCount={props.imageCount} hint={hint} busy={busy} queueCount={props.queueCount} />
      </Box>
    </Box>
  );
}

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
import React from "react";
import { matchesBinding } from "./keymap.js";
import { shouldPushUndoSnapshot, typingChainContinues } from "./inputUndo.js";
import { Box, useInput, type DOMElement } from "ink";
import { Text } from "./safeText.js";
import { parsePasteChunk } from "./pasteTokens.js";
import { color as palette } from "./theme.js";
import { isEscape } from "./keys.js";
import { setCaretRegion, type CaretLocator } from "./caret.js";
import { textWidth } from "./textWidth.js";
import { editInExternalEditor } from "./externalEditor.js";
import {
  deleteBackward,
  deleteRange,
  deleteWordBackward,
  enterNormal,
  initialVim,
  insertText,
  lineEnd,
  lineStart,
  moveTo,
  sanitizeComposerText,
  verticalMove,
  vimNormalKey,
  wordBackward,
  wordForward,
  type EditState,
  type VimState,
} from "./lineEditor.js";
import type { CommandInfo } from "./commands.js";
import { listFilesForCompletion } from "./fileComplete.js";
import { CommandPalette, paletteState, paletteWindow } from "./CommandPalette.js";
import { HistorySearch } from "./HistorySearch.js";
import { tabCompleteCommand } from "./palette.js";
import {
  appendHistory,
  loadHistory,
  searchHistory,
  type HistoryEntry,
} from "./history.js";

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

/** Which overlay menu (if any) is open. */
type Menu =
  | { kind: "palette"; query: string; selected: number; priorValue: string }
  | { kind: "history"; query: string; selected: number; priorValue: string }
  | { kind: "files"; start: number; token: string; candidates: string[]; selected: number };

/** Derive the @file completion context (only when no other menu is open). */
function deriveFileCompletion(
  value: string,
  cwd: string | undefined,
): { start: number; token: string; candidates: string[] } | null {
  if (!cwd) return null;
  let i = value.length - 1;
  while (i >= 0 && value[i] !== " " && value[i] !== "\n" && value[i] !== "\t") i--;
  const tokenStart = i + 1;
  const token = value.slice(tokenStart);
  if (token.length === 0 || token[0] !== "@") return null;
  const candidates = listFilesForCompletion(cwd, token.slice(1));
  if (candidates.length === 0) return null;
  return { start: tokenStart, token, candidates };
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
    historyRef.current =
      historyPath === null ? [] : loadHistory(historyPath ?? undefined);
  }
  const histNavIdxRef = React.useRef<number>(-1);
  const draftRef = React.useRef<string>("");

  const [menu, setMenu] = React.useState<Menu | null>(null);

  /** The text block the caret lives in; its lay-out position anchors the cursor. */
  const textRef = React.useRef<DOMElement | null>(null);
  // Read through a ref so the attach callback can stay identity-stable while
  // still seeing this render's cursor.
  const caretLocateRef = React.useRef<CaretLocator>(() => null);
  // Declared from the ref callback: it runs on every commit, before the frame
  // is written, so the caret never parks on the previous frame's geometry.
  const attachText = React.useCallback(
    (node: DOMElement | null): void => {
      textRef.current = node;
      // Delegate through the ref: the attach callback runs once at mount, while
      // the locator is rebuilt on every render to follow the cursor.
      setCaretRegion(node, (width, height) => caretLocateRef.current(width, height));
    },
    [],
  );
  /** Cells the per-line prefix (`› `) takes before the text starts. */
  const PREFIX_WIDTH = 2;

 // Auto-open the palette when the input starts with `/`. The fuzzy query is
 // the first whitespace-delimited token after the sigil; anything beyond
 // (already-typed args) doesn't narrow the list.
  React.useEffect(() => {
    if (menu?.kind === "palette") {
      const q = value.startsWith("/") ? value.slice(1).split(/\s/)[0] ?? "" : "";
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
      setMenu({ kind: "palette", query: value.slice(1), selected: 0, priorValue: value });
    }
 // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const fileCompletion =
    menu === null || menu.kind === "files" ? deriveFileCompletion(value, cwd) : null;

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
        const nextQuery = result.nextInput.startsWith("/")
          ? result.nextInput.slice(1).split(/\s/)[0] ?? ""
          : result.nextInput;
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
    [apply],
  );

  const acceptFile = React.useCallback(
    (m: Extract<Menu, { kind: "files" }>) => {
      const candidate = m.candidates[Math.min(m.selected, m.candidates.length - 1)];
      if (candidate === undefined) return;
      const before = value.slice(0, m.start);
      let insertion = "@" + candidate;
      insertion += candidate.endsWith("/") ? "" : " ";
      onChange(before + insertion);
      setMenu(null);
    },
    [value, onChange],
  );

 // -------------------------------------------------------------------------
 // Keys
 // -------------------------------------------------------------------------
  useInput(
    (input, key) => {
 // Ctrl+C always cancels / exits.
      if (matchesBinding("session.interrupt", input, key)) {
        onCancel();
        return;
      }
      if (disabled) return;

 // Ctrl+K toggles the command palette (works with any input content —
 // the palette restores the prior input on Esc).
      if (matchesBinding("session.palette", input, key)) {
        if (menu?.kind === "palette") {
          closeMenu(true);
        } else {
          setMenu({
            kind: "palette",
            query: value.startsWith("/") ? value.slice(1) : "",
            selected: 0,
            priorValue: value,
          });
          if (!value.startsWith("/")) onChange("/");
        }
        return;
      }

 // Ctrl+R opens/cycles reverse history search.
      if (matchesBinding("prompt.history", input, key)) {
        if (menu?.kind === "history") {
 // Cycle to the next older match.
          const entries = historyRef.current ?? [];
          const matches = searchHistory(entries, menu.query, 50);
          if (matches.length > 1) {
            setMenu({ ...menu, selected: (menu.selected + 1) % matches.length });
          }
        } else {
          setMenu({ kind: "history", query: "", selected: 0, priorValue: value });
        }
        return;
      }

 // ---- menu key routing ---------------------------------------------
      if (menu !== null) {
        if (isEscape(input, key)) {
 // Restore whatever the user had before the menu opened.
          closeMenu(true);
          return;
        }
 // Menu size for wrap-around navigation.
        const size =
          menu.kind === "palette" && commands
            ? paletteState(commands, menu.query, menu.selected).filtered.length
            : menu.kind === "history"
              ? searchHistory(historyRef.current ?? [], menu.query, 50).length
              : menu.kind === "files"
                ? menu.candidates.length
                : 0;
        if (key.upArrow || (key.ctrl && input === "p")) {
          setMenu({ ...menu, selected: menu.selected <= 0 ? Math.max(0, size - 1) : menu.selected - 1 });
          return;
        }
        if (key.downArrow || (key.ctrl && input === "n")) {
          setMenu({ ...menu, selected: size === 0 ? 0 : (menu.selected + 1) % size });
          return;
        }
        if (key.tab) {
          if (menu.kind === "palette") completePalette(menu);
          else if (menu.kind === "history") acceptHistory(menu);
          else acceptFile(menu);
          return;
        }
        if (key.return && !key.shift) {
          if (menu.kind === "palette") acceptPalette(menu);
          else if (menu.kind === "history") acceptHistory(menu);
          else acceptFile(menu);
          return;
        }
 // Typing refines palette/history queries; for the file menu we let
 // normal editing continue and re-derive candidates below.
        if (menu.kind === "palette") {
          if (key.backspace || key.delete) {
            if (value === "/") {
 // Deleting the sigil closes the palette entirely.
              onChange("");
              setMenu(null);
            } else if (value.length > 0) {
              onChange(value.slice(0, -1));
            }
            return;
          }
          if (input.length > 0 && !key.ctrl && !key.meta) {
            onChange(value + sanitizeComposerText(input));
            return;
          }
          return; // swallow everything else while the palette is open
        }
        if (menu.kind === "history") {
          if (key.backspace || key.delete) {
            setMenu({ ...menu, query: menu.query.slice(0, -1), selected: 0 });
            return;
          }
          if (input.length > 0 && !key.ctrl && !key.meta) {
            setMenu({ ...menu, query: menu.query + sanitizeComposerText(input), selected: 0 });
            return;
          }
          return;
        }
 // files menu: fall through to normal editing; candidates re-derive.
      }

 // ---- plain editing ---------------------------------------------------
      const state: EditState = { value, cursor };

      if (matchesBinding("prompt.externalEditor", input, key)) {
        const { stdin } = process;
        const raw = stdin.isTTY ? stdin.isRaw : false;
        if (stdin.isTTY) stdin.setRawMode(false);
        const r = editInExternalEditor(value);
        if (stdin.isTTY) stdin.setRawMode(raw);
        if (r.ok) apply({ value: r.text, cursor: r.text.length });
        else onNotice?.(`external editor: ${r.error}`);
        return;
      }

      const submit = (queue: boolean, interrupt = false): void => {
        const text = value.trim();
        if (text.length === 0) return;
        // A submitted prompt is a closed editing session — undoing into it
        // from the empty next prompt would resurrect text the user already
        // sent (they have history recall for that).
        undoRef.current = [];
        lastTypeRef.current = false;
 // Persist to history (skip exact duplicates of the latest entry).
        const entries = historyRef.current ?? [];
        if (entries[0]?.text !== text) {
          const entry: HistoryEntry = { text, cwd: cwd ?? "", at: Date.now() };
          historyRef.current = [entry, ...entries];
          if (historyPath !== null) {
            appendHistory(entry, historyPath ?? undefined);
          }
        }
        histNavIdxRef.current = -1;
        draftRef.current = "";
        if (vimMode) setVim((v) => ({ ...v, mode: "insert", pending: "", undo: [] }));
        const delivery = busy ? (interrupt ? "interrupt" : queue ? "queue" : "steer") : "auto";
        onSubmit(text, delivery);
      };

      if (busy && key.ctrl && input === "q") {
        submit(true);
        return;
      }

      if (busy && key.ctrl && input === "x") {
        submit(false, true);
        return;
      }

 // History navigation (menus closed, cursor on the first / last line).
      const browseHistory = (dir: -1 | 1): void => {
        const entries = historyRef.current ?? [];
        const idx = histNavIdxRef.current;
        if (dir === -1) {
          if (entries.length === 0) return;
          const next = idx === -1 ? 0 : Math.min(entries.length - 1, idx + 1);
          if (idx === -1) draftRef.current = value;
          const v = entries[next];
          if (v !== undefined) onChange(v.text);
          histNavIdxRef.current = next;
          return;
        }
        if (idx === -1) return;
        const next = idx - 1;
        if (next < 0) {
          onChange(draftRef.current);
          draftRef.current = "";
          histNavIdxRef.current = -1;
          return;
        }
        const v = entries[next];
        if (v !== undefined) onChange(v.text);
        histNavIdxRef.current = next;
      };

 // Ink maps \r → key.return and \n → key.enter. Raw-mode terminals send
 // \r, but PTYs/paste paths may deliver \n — treat both as submit.
      // Ink exposes CR as key.return; PTYs and paste paths can deliver LF
      // instead. Ink cannot reliably distinguish ESC+CR/LF (Alt+Enter) from
      // those plain Enter bytes, so the explicit queue lane uses Ctrl+Q.
      const paste = parsePasteChunk(input);
      if (paste) {
        const token = props.onPasteText?.(paste.content) ?? null;
        apply(insertText(state, (token ?? paste.content) + paste.rest));
        return;
      }

      const enter = key.return || input === "\n" || input === "\r";

      if (vimMode && vim.mode === "insert" && isEscape(input, key)) {
        const r = enterNormal(state, vim);
        setVim(r.vim);
        apply(r.state);
        return;
      }

      if (normal) {
        if (enter && !key.shift) {
          submit(key.ctrl || key.meta);
          return;
        }
        if (isEscape(input, key)) {
          setVim((v) => ({ ...v, pending: "" }));
          return;
        }
        if (key.ctrl || key.meta) return;
        const keys = key.leftArrow
          ? "h"
          : key.rightArrow
            ? "l"
            : key.upArrow
              ? "k"
              : key.downArrow
                ? "j"
                : key.backspace || key.delete
                  ? "h"
                  : input;
        let cur = state;
        let v = vim;
        const chars = [...keys];
        for (let k = 0; k < chars.length; k++) {
          const action = vimNormalKey(cur, v, chars[k]!);
          if (action === null) continue;
          v = action.vim;
          if (action.kind === "submit") {
            setVim(v);
            submit(false);
            return;
          }
          if (action.kind === "history") {
            setVim(v);
            browseHistory(action.dir);
            return;
          }
          cur = action.state;
          if (v.mode === "insert") {
 // The rest of a pasted chunk after `i`/`a`/… is typed text.
            const tail = chars.slice(k + 1).join("");
            if (tail) cur = insertText(cur, tail);
            break;
          }
        }
        setVim(v);
        apply(cur);
        return;
      }

      // Esc in plain insert mode opens the queryless history browser — the
      // same newest-first popup Ctrl+R raises, entered without a search chord.
      // The composer draft is stashed in priorValue and restored untouched if
      // the browser is Esc-cancelled, so the round trip is non-destructive.
      // Vim insert mode never reaches here: its Esc leaves insert mode above.
      if (isEscape(input, key)) {
        setMenu({ kind: "history", query: "", selected: 0, priorValue: value });
        return;
      }

      if (enter && !key.shift) {
        if (value[cursor - 1] === "\\" && key.return) {
          apply(insertText(deleteBackward(state), "\n"));
          return;
        }
        submit(key.ctrl || key.meta);
        return;
      }
      if (matchesBinding("prompt.pasteImage", input, key)) {
        const token = props.onPasteImage?.();
        if (token) apply(insertText(state, token));
        return;
      }
      if (matchesBinding("prompt.newline", input, key)) {
        apply(insertText(state, "\n"));
        return;
      }
      if (matchesBinding("input.undo", input, key)) {
        undo();
        return;
      }

      if (key.upArrow || key.downArrow) {
        const dir = key.upArrow ? -1 : 1;
        const next = verticalMove(state, dir);
        if (next === null) {
          // Queued follow-ups take precedence over history on the way up: the
          // newest queued prompt comes back into the composer for editing,
          // ahead of whatever draft was being typed (one per line).
          if (dir === -1 && onTakeBackQueued) {
            const text = onTakeBackQueued();
            if (text !== undefined) {
              const combined = value.length > 0 ? `${text}\n${value}` : text;
              apply({ value: combined, cursor: combined.length });
              return;
            }
          }
          browseHistory(dir);
        } else apply(moveTo(state, next));
        return;
      }
      if (key.leftArrow) {
        apply(moveTo(state, key.meta || key.ctrl ? wordBackward(value, cursor) : cursor - 1));
        return;
      }
      if (key.rightArrow) {
        apply(moveTo(state, key.meta || key.ctrl ? wordForward(value, cursor) : cursor + 1));
        return;
      }
      if (key.ctrl && input === "a") {
        apply(moveTo(state, lineStart(value, cursor)));
        return;
      }
      if (key.ctrl && input === "e") {
        apply(moveTo(state, lineEnd(value, cursor)));
        return;
      }
      if (key.meta && input === "b") {
        apply(moveTo(state, wordBackward(value, cursor)));
        return;
      }
      if (key.meta && input === "f") {
        apply(moveTo(state, wordForward(value, cursor)));
        return;
      }
      if (key.ctrl && input === "w") {
        apply(deleteWordBackward(state));
        return;
      }
      if (key.ctrl && input === "u") {
        apply(deleteRange(state, lineStart(value, cursor), cursor));
        return;
      }

      if (key.backspace || key.delete) {
        apply(deleteBackward(state));
        return;
      }
      if (input.length > 0 && !key.ctrl && !key.meta) {
        apply(insertText(state, input), input);
        return;
      }
    },
    { isActive: true },
  );

  // Keep the @file menu in sync with the input. Opens when an @token appears,
  // refreshes candidates when the token changes, closes when the token is gone.
  // Guarded on token/menu.kind (not the candidates array) so it only fires on a
  // real change: deriveFileCompletion returns a fresh candidates array every
  // render, so depending on it would re-open the menu each render.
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileCompletion?.token, menu?.kind]);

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
      {menu?.kind === "palette" && commands ? (
        <CommandPalette
          query={menu.query}
          commands={commands}
          selected={menu.selected}
        />
      ) : null}
      {menu?.kind === "history" ? (
        <HistorySearch
          query={menu.query}
          entries={historyRef.current ?? []}
          selected={menu.selected}
        />
      ) : null}
      {menu?.kind === "files"
        ? (() => {
            const total = menu.candidates.length;
            const { start, end } = paletteWindow(total, menu.selected, 8);
            const windowed = menu.candidates.slice(start, end);
            const hiddenAbove = start;
            const hiddenBelow = total - end;
            return (
              <Box flexDirection="column" marginBottom={0} paddingLeft={2}>
                <Text dimColor>files — ↑↓ select · ↵/⇥ accept · esc dismiss</Text>
                {hiddenAbove > 0 ? <Text dimColor>  ↑ {hiddenAbove} more</Text> : null}
                {windowed.map((c, i) => {
                  const idx = start + i;
                  return (
                    <Text
                      key={c}
                      color={idx === menu.selected ? palette.accent : undefined}
                      bold={idx === menu.selected}
                    >
                      {idx === menu.selected ? "▸ " : "  "}@{c}
                    </Text>
                  );
                })}
                {hiddenBelow > 0 ? <Text dimColor>  ↓ {hiddenBelow} more</Text> : null}
              </Box>
            );
          })()
        : null}

      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={disabled ? palette.edge : busy ? palette.warn : palette.borderFocus}
        paddingX={1}
      >
        <Box ref={attachText} flexDirection="column">
          {showPlaceholder ? (
            <Text dimColor>
              {placeholder ??
                "Type a message. / for commands, @ for files, Ctrl+R history."}
            </Text>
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
        <Box justifyContent="space-between">
          <Text dimColor wrap="truncate-end">
            {vimMode ? (normal ? "-- NORMAL -- " : "-- INSERT -- ") : ""}
            {(props.imageCount ?? 0) > 0 ? `[${props.imageCount} image${props.imageCount === 1 ? "" : "s"} staged] ` : ""}
            {hint ??
              (busy
                ? "↵ steer · ^Q queue · ↑ take back · ^C stop"
                : "↵ send · ^J newline · / commands · @ files · ^R history")}
          </Text>
          {(props.queueCount ?? 0) > 0 || vimMode ? (
            <Text wrap="truncate-end">
              {(props.queueCount ?? 0) > 0 ? (
                <Text color={palette.info} bold>
                  {props.queueCount} queued
                </Text>
              ) : null}
              {(props.queueCount ?? 0) > 0 && vimMode ? <Text dimColor> · </Text> : null}
              {vimMode ? <Text dimColor>vim</Text> : null}
            </Text>
          ) : null}
        </Box>
      </Box>
    </Box>
  );
}

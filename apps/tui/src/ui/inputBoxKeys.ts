// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Key handling and menu state primitives for the multi-line input box.
 * Interprets keys for the mutually-exclusive palette / history / @file menus
 * and performs plain and vim-normal editing against the current draft.
 */
import type React from "react";
import type { Key } from "ink";
import { matchesBinding } from "./keymap.js";
import { parsePasteChunk } from "./pasteTokens.js";
import { isEscape } from "./keys.js";
import { editInExternalEditor } from "./externalEditor.js";
import {
  deleteBackward,
  deleteRange,
  deleteWordBackward,
  enterNormal,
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
import { paletteState } from "./CommandPalette.js";
import { appendHistory, searchHistory, type HistoryEntry } from "./history.js";

/** Which overlay menu (if any) is open. */
export type Menu =
  | { kind: "palette"; query: string; selected: number; priorValue: string }
  | { kind: "history"; query: string; selected: number; priorValue: string }
  | {
      kind: "files";
      start: number;
      token: string;
      candidates: string[];
      selected: number;
    };

/** Derive the @file completion context (only when no other menu is open). */
export function deriveFileCompletion(value: string, cwd: string | undefined): { start: number; token: string; candidates: string[] } | null {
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

export type InputBoxKeyContext = {
  value: string;
  cursor: number;
  disabled: boolean | undefined;
  busy: boolean;
  vimMode: boolean;
  normal: boolean;
  vim: VimState;
  menu: Menu | null;
  commands: readonly CommandInfo[] | undefined;
  cwd: string | undefined;
  historyPath: string | null | undefined;
  onCancel: () => void;
  onChange: (next: string) => void;
  onSubmit: (text: string, delivery?: "auto" | "queue" | "steer" | "interrupt") => void;
  onNotice: ((text: string) => void) | undefined;
  onTakeBackQueued: (() => string | undefined) | undefined;
  onPasteText: ((content: string) => string | null) | undefined;
  onPasteImage: (() => string | null) | undefined;
  setMenu: React.Dispatch<React.SetStateAction<Menu | null>>;
  setVim: React.Dispatch<React.SetStateAction<VimState>>;
  apply: (next: EditState, typed?: string) => void;
  undo: () => void;
  closeMenu: (restorePrior: boolean) => void;
  acceptPalette: (m: Extract<Menu, { kind: "palette" }>) => void;
  completePalette: (m: Extract<Menu, { kind: "palette" }>) => void;
  acceptHistory: (m: Extract<Menu, { kind: "history" }>) => void;
  acceptFile: (m: Extract<Menu, { kind: "files" }>) => void;
  historyRef: React.MutableRefObject<HistoryEntry[] | null>;
  histNavIdxRef: React.MutableRefObject<number>;
  draftRef: React.MutableRefObject<string>;
  undoRef: React.MutableRefObject<Array<{ value: string; cursor: number }>>;
  lastTypeRef: React.MutableRefObject<boolean>;
};

function submitInput(ctx: InputBoxKeyContext, queue: boolean, interrupt = false): void {
  const text = ctx.value.trim();
  if (text.length === 0) return;
  // A submitted prompt is a closed editing session — undoing into it
  // from the empty next prompt would resurrect text the user already
  // sent (they have history recall for that).
  ctx.undoRef.current = [];
  ctx.lastTypeRef.current = false;
  // Persist to history (skip exact duplicates of the latest entry).
  const entries = ctx.historyRef.current ?? [];
  if (entries[0]?.text !== text) {
    const entry: HistoryEntry = { text, cwd: ctx.cwd ?? "", at: Date.now() };
    ctx.historyRef.current = [entry, ...entries];
    if (ctx.historyPath !== null) {
      appendHistory(entry, ctx.historyPath ?? undefined);
    }
  }
  ctx.histNavIdxRef.current = -1;
  ctx.draftRef.current = "";
  if (ctx.vimMode) ctx.setVim((v) => ({ ...v, mode: "insert", pending: "", undo: [] }));
  const delivery = ctx.busy ? (interrupt ? "interrupt" : queue ? "queue" : "steer") : "auto";
  ctx.onSubmit(text, delivery);
}

function browseHistory(ctx: InputBoxKeyContext, value: string, dir: -1 | 1): void {
  const entries = ctx.historyRef.current ?? [];
  const idx = ctx.histNavIdxRef.current;
  if (dir === -1) {
    if (entries.length === 0) return;
    const next = idx === -1 ? 0 : Math.min(entries.length - 1, idx + 1);
    if (idx === -1) ctx.draftRef.current = value;
    const v = entries[next];
    if (v !== undefined) ctx.onChange(v.text);
    ctx.histNavIdxRef.current = next;
    return;
  }
  if (idx === -1) return;
  const next = idx - 1;
  if (next < 0) {
    ctx.onChange(ctx.draftRef.current);
    ctx.draftRef.current = "";
    ctx.histNavIdxRef.current = -1;
    return;
  }
  const v = entries[next];
  if (v !== undefined) ctx.onChange(v.text);
  ctx.histNavIdxRef.current = next;
}

function handleMenuShortcut(ctx: InputBoxKeyContext, input: string, key: Key): boolean {
  // Ctrl+K toggles the command palette (works with any input content —
  // the palette restores the prior input on Esc).
  if (matchesBinding("session.palette", input, key)) {
    if (ctx.menu?.kind === "palette") {
      ctx.closeMenu(true);
    } else {
      ctx.setMenu({
        kind: "palette",
        query: ctx.value.startsWith("/") ? ctx.value.slice(1) : "",
        selected: 0,
        priorValue: ctx.value,
      });
      if (!ctx.value.startsWith("/")) ctx.onChange("/");
    }
    return true;
  }

  // Ctrl+R opens/cycles reverse history search.
  if (matchesBinding("prompt.history", input, key)) {
    if (ctx.menu?.kind === "history") {
      // Cycle to the next older match.
      const entries = ctx.historyRef.current ?? [];
      const matches = searchHistory(entries, ctx.menu.query, 50);
      if (matches.length > 1) {
        ctx.setMenu({
          ...ctx.menu,
          selected: (ctx.menu.selected + 1) % matches.length,
        });
      }
    } else {
      ctx.setMenu({
        kind: "history",
        query: "",
        selected: 0,
        priorValue: ctx.value,
      });
    }
    return true;
  }
  return false;
}

function handleOpenMenuInput(ctx: InputBoxKeyContext, input: string, key: Key): boolean {
  const menu = ctx.menu;
  if (menu === null) return false;
  if (isEscape(input, key)) {
    // Restore whatever the user had before the menu opened.
    ctx.closeMenu(true);
    return true;
  }
  // Menu size for wrap-around navigation.
  const size =
    menu.kind === "palette" && ctx.commands
      ? paletteState(ctx.commands, menu.query, menu.selected).filtered.length
      : menu.kind === "history"
        ? searchHistory(ctx.historyRef.current ?? [], menu.query, 50).length
        : menu.kind === "files"
          ? menu.candidates.length
          : 0;
  if (key.upArrow || (key.ctrl && input === "p")) {
    ctx.setMenu({
      ...menu,
      selected: menu.selected <= 0 ? Math.max(0, size - 1) : menu.selected - 1,
    });
    return true;
  }
  if (key.downArrow || (key.ctrl && input === "n")) {
    ctx.setMenu({
      ...menu,
      selected: size === 0 ? 0 : (menu.selected + 1) % size,
    });
    return true;
  }
  if (key.tab) {
    if (menu.kind === "palette") ctx.completePalette(menu);
    else if (menu.kind === "history") ctx.acceptHistory(menu);
    else ctx.acceptFile(menu);
    return true;
  }
  if (key.return && !key.shift) {
    if (menu.kind === "palette") ctx.acceptPalette(menu);
    else if (menu.kind === "history") ctx.acceptHistory(menu);
    else ctx.acceptFile(menu);
    return true;
  }
  // Typing refines palette/history queries; for the file menu we let
  // normal editing continue and re-derive candidates below.
  if (menu.kind === "palette") {
    if (key.backspace || key.delete) {
      if (ctx.value === "/") {
        // Deleting the sigil closes the palette entirely.
        ctx.onChange("");
        ctx.setMenu(null);
      } else if (ctx.value.length > 0) {
        ctx.onChange(ctx.value.slice(0, -1));
      }
      return true;
    }
    if (input.length > 0 && !key.ctrl && !key.meta) {
      ctx.onChange(ctx.value + sanitizeComposerText(input));
      return true;
    }
    return true; // swallow everything else while the palette is open
  }
  if (menu.kind === "history") {
    if (key.backspace || key.delete) {
      ctx.setMenu({ ...menu, query: menu.query.slice(0, -1), selected: 0 });
      return true;
    }
    if (input.length > 0 && !key.ctrl && !key.meta) {
      ctx.setMenu({
        ...menu,
        query: menu.query + sanitizeComposerText(input),
        selected: 0,
      });
      return true;
    }
    return true;
  }
  // files menu: fall through to normal editing; candidates re-derive.
  return false;
}

function handleVimNormalInput(ctx: InputBoxKeyContext, state: EditState, enter: boolean, input: string, key: Key): void {
  if (enter && !key.shift) {
    submitInput(ctx, key.ctrl || key.meta);
    return;
  }
  if (isEscape(input, key)) {
    ctx.setVim((v) => ({ ...v, pending: "" }));
    return;
  }
  if (key.ctrl || key.meta) return;
  const keys = key.leftArrow ? "h" : key.rightArrow ? "l" : key.upArrow ? "k" : key.downArrow ? "j" : key.backspace || key.delete ? "h" : input;
  let cur = state;
  let v = ctx.vim;
  const chars = [...keys];
  for (let k = 0; k < chars.length; k++) {
    const action = vimNormalKey(cur, v, chars[k]!);
    if (action === null) continue;
    v = action.vim;
    if (action.kind === "submit") {
      ctx.setVim(v);
      submitInput(ctx, false);
      return;
    }
    if (action.kind === "history") {
      ctx.setVim(v);
      browseHistory(ctx, ctx.value, action.dir);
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
  ctx.setVim(v);
  ctx.apply(cur);
}

function handlePlainInput(ctx: InputBoxKeyContext, state: EditState, input: string, key: Key): void {
  // ---- plain editing ---------------------------------------------------
  if (matchesBinding("prompt.externalEditor", input, key)) {
    const { stdin } = process;
    const raw = stdin.isTTY ? stdin.isRaw : false;
    if (stdin.isTTY) stdin.setRawMode(false);
    const r = editInExternalEditor(ctx.value);
    if (stdin.isTTY) stdin.setRawMode(raw);
    if (r.ok) ctx.apply({ value: r.text, cursor: r.text.length });
    else ctx.onNotice?.(`external editor: ${r.error}`);
    return;
  }

  if (ctx.busy && key.ctrl && input === "q") {
    submitInput(ctx, true);
    return;
  }

  if (ctx.busy && key.ctrl && input === "x") {
    submitInput(ctx, false, true);
    return;
  }

  // Ink maps \r → key.return and \n → key.enter. Raw-mode terminals send
  // \r, but PTYs/paste paths may deliver \n — treat both as submit.
  // Ink exposes CR as key.return; PTYs and paste paths can deliver LF
  // instead. Ink cannot reliably distinguish ESC+CR/LF (Alt+Enter) from
  // those plain Enter bytes, so the explicit queue lane uses Ctrl+Q.
  const paste = parsePasteChunk(input);
  if (paste) {
    const token = ctx.onPasteText?.(paste.content) ?? null;
    ctx.apply(insertText(state, (token ?? paste.content) + paste.rest));
    return;
  }

  const enter = key.return || input === "\n" || input === "\r";

  if (ctx.vimMode && ctx.vim.mode === "insert" && isEscape(input, key)) {
    const r = enterNormal(state, ctx.vim);
    ctx.setVim(r.vim);
    ctx.apply(r.state);
    return;
  }

  if (ctx.normal) {
    handleVimNormalInput(ctx, state, enter, input, key);
    return;
  }

  // Esc in plain insert mode opens the queryless history browser — the
  // same newest-first popup Ctrl+R raises, entered without a search chord.
  // The composer draft is stashed in priorValue and restored untouched if
  // the browser is Esc-cancelled, so the round trip is non-destructive.
  // Vim insert mode never reaches here: its Esc leaves insert mode above.
  if (isEscape(input, key)) {
    ctx.setMenu({
      kind: "history",
      query: "",
      selected: 0,
      priorValue: ctx.value,
    });
    return;
  }

  if (enter && !key.shift) {
    if (ctx.value[ctx.cursor - 1] === "\\" && key.return) {
      ctx.apply(insertText(deleteBackward(state), "\n"));
      return;
    }
    submitInput(ctx, key.ctrl || key.meta);
    return;
  }
  if (matchesBinding("prompt.pasteImage", input, key)) {
    const token = ctx.onPasteImage?.();
    if (token) ctx.apply(insertText(state, token));
    return;
  }
  if (matchesBinding("prompt.newline", input, key)) {
    ctx.apply(insertText(state, "\n"));
    return;
  }
  if (matchesBinding("input.undo", input, key)) {
    ctx.undo();
    return;
  }

  if (key.upArrow || key.downArrow) {
    const dir = key.upArrow ? -1 : 1;
    const next = verticalMove(state, dir);
    if (next === null) {
      // Queued follow-ups take precedence over history on the way up: the
      // newest queued prompt comes back into the composer for editing,
      // ahead of whatever draft was being typed (one per line).
      if (dir === -1 && ctx.onTakeBackQueued) {
        const text = ctx.onTakeBackQueued();
        if (text !== undefined) {
          const combined = ctx.value.length > 0 ? `${text}\n${ctx.value}` : text;
          ctx.apply({ value: combined, cursor: combined.length });
          return;
        }
      }
      browseHistory(ctx, ctx.value, dir);
    } else ctx.apply(moveTo(state, next));
    return;
  }
  if (key.leftArrow) {
    ctx.apply(moveTo(state, key.meta || key.ctrl ? wordBackward(ctx.value, ctx.cursor) : ctx.cursor - 1));
    return;
  }
  if (key.rightArrow) {
    ctx.apply(moveTo(state, key.meta || key.ctrl ? wordForward(ctx.value, ctx.cursor) : ctx.cursor + 1));
    return;
  }
  if (key.ctrl && input === "a") {
    ctx.apply(moveTo(state, lineStart(ctx.value, ctx.cursor)));
    return;
  }
  if (key.ctrl && input === "e") {
    ctx.apply(moveTo(state, lineEnd(ctx.value, ctx.cursor)));
    return;
  }
  if (key.meta && input === "b") {
    ctx.apply(moveTo(state, wordBackward(ctx.value, ctx.cursor)));
    return;
  }
  if (key.meta && input === "f") {
    ctx.apply(moveTo(state, wordForward(ctx.value, ctx.cursor)));
    return;
  }
  if (key.ctrl && input === "w") {
    ctx.apply(deleteWordBackward(state));
    return;
  }
  if (key.ctrl && input === "u") {
    ctx.apply(deleteRange(state, lineStart(ctx.value, ctx.cursor), ctx.cursor));
    return;
  }

  if (key.backspace || key.delete) {
    ctx.apply(deleteBackward(state));
    return;
  }
  if (input.length > 0 && !key.ctrl && !key.meta) {
    ctx.apply(insertText(state, input), input);
    return;
  }
}

export function handleInputBoxInput(ctx: InputBoxKeyContext, input: string, key: Key): void {
  // Ctrl+C always cancels / exits.
  if (matchesBinding("session.interrupt", input, key)) {
    ctx.onCancel();
    return;
  }
  if (ctx.disabled) return;
  if (handleMenuShortcut(ctx, input, key)) return;
  if (handleOpenMenuInput(ctx, input, key)) return;
  const state: EditState = { value: ctx.value, cursor: ctx.cursor };
  handlePlainInput(ctx, state, input, key);
}

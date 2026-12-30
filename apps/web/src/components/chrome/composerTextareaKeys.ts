import { findMentionAtCaret } from "../../state/composerRefs.js";
import { browseStep, loadPromptHistory } from "../../state/promptHistory.js";
import { mentionMenuHandleKey, detectTrigger, type MenuProvider, type Trigger } from "../MentionMenu.js";
import type { SendKey } from "../../prefs.js";

export interface HistoryRefs {
  idx: React.MutableRefObject<number>;
  draft: React.MutableRefObject<string>;
  value: React.MutableRefObject<string>;
}

interface TextareaKeyDownContext {
  value: string;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  menuProvider?: MenuProvider | undefined;
  trigger: Trigger | null;
  setTrigger(trigger: Trigger | null): void;
  onChange(v: string): void;
  sendKey: SendKey;
  busy: boolean;
  send(delivery?: "auto" | "queue" | "steer"): void;
  onStop(): void;
  hist: HistoryRefs;
}

export function handleTextareaKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>, ctx: TextareaKeyDownContext): void {
  // IME composition (Chinese/Japanese input) uses Enter to commit a
  // candidate; that must not send the message.
  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
  // Let the mention/command menu consume navigation + pick keys first.
  if (ctx.menuProvider && ctx.trigger && mentionMenuHandleKey(e)) {
    e.preventDefault();
    return;
  }
  // Atomic @mention delete: remove whole `@path` / `@path:L1-2` token.
  if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const el = ctx.textareaRef.current;
    if (el && el.selectionStart === el.selectionEnd) {
      const span = findMentionAtCaret(ctx.value, el.selectionStart, e.key === "Backspace" ? "backspace" : "delete");
      if (span) {
        e.preventDefault();
        const next = ctx.value.slice(0, span.start) + ctx.value.slice(span.end);
        ctx.onChange(next);
        requestAnimationFrame(() => {
          el.setSelectionRange(span.start, span.start);
          if (ctx.menuProvider) ctx.setTrigger(detectTrigger(next, span.start));
        });
        return;
      }
    }
  }
  // History browse on vertical edges, mirroring the TUI composer:
  // ArrowUp on the first line (or in an empty box) recalls older
  // prompts; ArrowDown on the last line steps newer and finally back
  // to the stashed draft. Mid-text arrows keep their caret meaning.
  if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const el = ctx.textareaRef.current;
    if (el && el.selectionStart === el.selectionEnd) {
      const onFirstLine = !ctx.value.slice(0, el.selectionStart).includes("\n");
      const onLastLine = !ctx.value.slice(el.selectionEnd).includes("\n");
      // Editing a recalled entry ends the browse: the index only
      // survives while the text is still exactly what recall put
      // there, so typed input never triggers a surprise jump.
      if (ctx.hist.idx.current >= 0 && ctx.value !== ctx.hist.value.current) {
        ctx.hist.idx.current = -1;
      }
      const browsing = ctx.hist.idx.current >= 0;
      const wantOlder = e.key === "ArrowUp" && onFirstLine;
      const wantNewer = e.key === "ArrowDown" && onLastLine && browsing;
      if (wantOlder || wantNewer) {
        const entries = loadPromptHistory();
        const next = browseStep(entries, ctx.hist.idx.current, wantOlder ? -1 : 1);
        if (next !== ctx.hist.idx.current && (next >= 0 || browsing)) {
          e.preventDefault();
          if (!browsing) ctx.hist.draft.current = ctx.value;
          ctx.hist.idx.current = next;
          const recalled = next >= 0 ? entries[next] : ctx.hist.draft.current;
          ctx.hist.value.current = recalled;
          ctx.onChange(recalled);
          return;
        }
      }
    }
  }
  if (e.key === "Enter" && !e.shiftKey) {
    const mod = e.metaKey || e.ctrlKey;
    if (ctx.sendKey === "mod-enter" && !mod && !ctx.busy) {
      // Idle: Enter inserts a newline; Ctrl/Cmd+Enter sends. While a turn is
      // running Enter still sends (steers) and Ctrl/Cmd+Enter queues.
    } else {
      e.preventDefault();
      if (mod && ctx.busy) ctx.send("queue");
      else if (ctx.busy) ctx.send("steer");
      else ctx.send("auto");
    }
  } else if (e.key === "Escape" && ctx.busy) {
    e.preventDefault();
    ctx.onStop();
  }
}

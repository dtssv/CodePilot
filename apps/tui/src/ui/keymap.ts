/**
 * Declarative key map: the single source for what the help panel shows about
 * keyboard shortcuts. Each entry has a stable `id` so key handling code can
 * reference the same binding (and a future configurable-keybinding layer can
 * remap by id without touching the help text).
 *
 * NOTE: the actual key handling still lives in the components (InputBox, App,
 * overlays). This module unifies the *displayed* truth; keep it in sync when
 * adding a binding — the help panel renders exactly this table.
 */

export interface KeyBinding {
  /** Stable identifier, e.g. "prompt.send". */
  id: string;
  /** Human key chord, e.g. "Ctrl+K". */
  keys: string;
  /** What it does, phrased for the help panel. */
  what: string;
}

export interface KeyGroup {
  title: string;
  items: readonly KeyBinding[];
}

export const KEYMAP: readonly KeyGroup[] = [
  {
    title: "Prompt",
    items: [
      { id: "prompt.palette", keys: "/", what: "command palette" },
      { id: "prompt.fileComplete", keys: "@", what: "add files to the prompt" },
      { id: "prompt.send", keys: "Enter", what: "send · open a card" },
      { id: "prompt.newline", keys: "Shift+Enter", what: "newline" },
      { id: "prompt.history", keys: "Ctrl+R", what: "search prompt history" },
      { id: "prompt.externalEditor", keys: "Ctrl+G", what: "edit the prompt in $EDITOR" },
    ],
  },
  {
    title: "Queue (while busy)",
    items: [
      { id: "queue.steer", keys: "Enter", what: "steer the running turn" },
      { id: "queue.enqueue", keys: "Ctrl+Q", what: "queue the prompt for after this turn" },
      { id: "queue.takeBack", keys: "↑", what: "pull the last queued prompt back into the editor" },
    ],
  },
  {
    title: "Transcript",
    items: [
      { id: "transcript.focus", keys: "Tab", what: "focus the transcript" },
      { id: "transcript.move", keys: "↑ ↓", what: "move focus · scroll" },
      { id: "transcript.page", keys: "PgUp PgDn", what: "page the transcript" },
      { id: "transcript.toolDetails", keys: "Ctrl+O", what: "tool call details" },
    ],
  },
  {
    title: "Session",
    items: [
      { id: "session.cycleMode", keys: "Shift+Tab", what: "cycle collaboration mode" },
      { id: "session.palette", keys: "Ctrl+K", what: "command palette" },
      { id: "session.interrupt", keys: "Ctrl+C", what: "cancel the running turn" },
      { id: "overlay.close", keys: "Esc", what: "close an overlay" },
    ],
  },
];

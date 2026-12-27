/** Status-line configuration contracts: the declarative item vocabulary, the
 * named presets, and the preset/command config union stored in user config.
 * Rendering machinery and the runtime payload live in config/statusLine. */

/** The declarative items a preset status line can show, in render order. */
export type StatusLineItem = "model" | "mode" | "context" | "branch" | "cwd" | "session" | "rate";

/** Named built-in presets → the item list they render. */
export const STATUS_LINE_PRESETS: Readonly<Record<string, readonly StatusLineItem[]>> = {
  minimal: ["model", "context"],
  default: ["model", "mode", "context", "branch"],
  verbose: ["model", "mode", "context", "branch", "cwd", "rate"],
};

export type StatusLinePresetName = keyof typeof STATUS_LINE_PRESETS;

/** A declarative, built-in status line. Renders in-process from the payload —
 * no subprocess. `preset` picks a named item list; `items` overrides it. */
export interface StatusLinePresetConfig {
  type: "preset";
  /** Named preset; ignored when `items` is given. Default "default". */
  preset?: StatusLinePresetName | undefined;
  /** Explicit item list (overrides `preset`). */
  items?: StatusLineItem[] | undefined;
  padding?: number | undefined;
  updateIntervalMs?: number | undefined;
}

/** A custom status-line script. The TUI spawns it per update and renders its
 * stdout; the session payload is piped on stdin as JSON. */
export interface StatusLineCommandConfig {
  type: "command";
  command: string;
  padding?: number | undefined;
  updateIntervalMs?: number | undefined;
  timeoutMs?: number | undefined;
}

export type StatusLineConfig = StatusLinePresetConfig | StatusLineCommandConfig;

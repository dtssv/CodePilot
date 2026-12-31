/**
 * Slash command dispatch. Selection-style commands (`/model`, `/provider`,
 * `/mode`, `/agent`, `/resume`, `/sessions`, `/goal`) open a picker when invoked
 * without args; an explicit argument is a shortcut.
 */

import { REASONING_EFFORT_CHOICES, reasoningEffortFromChoice } from "@codepilot/config/reasoningEffort.js";
import type { AgentMode, PermissionMode, PermissionPresetName, ReasoningEffort, ReasoningEffortChoice, SlashCommand } from "@codepilot/core";
import { BUILTIN_COMMANDS } from "@codepilot/skills/builtinCommands.js";
import { resolveSlashCommand } from "@codepilot/skills/slashCommands.js";
import {
  BROWSER_TASK_USAGE,
  browserTaskPrompt,
  commandDescriptionCopy,
  isBrowserDirectLine,
  parseExportArgs,
  parseRewindArgs,
} from "@codepilot/ui-kit";
import { t } from "../i18n.js";
import type { SessionController } from "./controller.js";
import { listThemeNames } from "./themes.js";

export type CommandResult =
  | { kind: "noop" }
  | { kind: "system"; text: string }
  | { kind: "submit-prompt"; text: string; displayAs?: string }
  | { kind: "user-bash"; command: string; excludeFromContext: boolean }
  | { kind: "browser-direct"; line: string }
  | { kind: "set-model"; model: string; providerId?: string }
  | { kind: "pick-think" }
  | { kind: "set-think"; choice: ReasoningEffortChoice | undefined }
  | { kind: "set-think-default"; effort: ReasoningEffort | undefined }
  | { kind: "set-provider"; providerId: string }
  | { kind: "list-models" }
  | { kind: "pick-provider" }
  | { kind: "pick-mode" }
  | { kind: "pick-preset" }
  | { kind: "set-preset"; name: PermissionPresetName }
  | { kind: "pick-agent" }
  | { kind: "pick-theme" }
  | { kind: "set-theme"; name: string }
  | { kind: "set-vim"; enabled?: boolean }
  | { kind: "pick-session" }
  | { kind: "pick-goal" }
  | { kind: "connect" }
  | { kind: "setup" }
  | { kind: "set-mode"; mode: PermissionMode }
  | { kind: "set-agent-mode"; mode: AgentMode }
  | { kind: "list-sessions" }
  | { kind: "resume"; sessionId: string }
  | { kind: "clear" }
  | { kind: "exit" }
  | { kind: "help"; text: string }
  | { kind: "show-plan" }
  | { kind: "compact"; focus?: string }
  | { kind: "retry" }
  | { kind: "goal"; objective: string }
  | { kind: "show-mcp" }
  | { kind: "show-hooks" }
  | { kind: "show-agents" }
  | { kind: "show-skills" }
  | { kind: "show-context"; precise?: boolean }
  | { kind: "show-cost" }
  | { kind: "show-usage" }
  | { kind: "show-artifacts" }
  | { kind: "show-tree" }
  | { kind: "reload" }
  | { kind: "login" }
  | { kind: "fork" }
  | { kind: "clone" }
  | { kind: "logout" }
  | { kind: "show-diff"; path?: string; staged?: boolean; turn?: boolean }
  | { kind: "branch"; index?: number }
  | { kind: "label"; index?: number; text?: string }
  | { kind: "trust"; revoke?: boolean }
  | {
      kind: "show-plugins";
      configOp?: {
        action: "set" | "reset";
        plugin: string;
        key: string;
        value?: string;
      };
    }
  | { kind: "show-invocations"; args?: string }
  | { kind: "show-tasks" }
  | {
      kind: "export";
      format: "markdown" | "jsonl" | "invocations" | "html";
      outPath?: string;
    }
  | { kind: "share" }
  | { kind: "copy" }
  | { kind: "find"; query?: string }
  | { kind: "rename"; name?: string }
  | { kind: "undo" }
  | { kind: "redo" }
  | { kind: "rewind"; count: number; files: boolean }
  | { kind: "init"; force: boolean }
  | { kind: "remote-qr" }
  | { kind: "open-web" }
  | { kind: "schedule-list" }
  | { kind: "gc-artifacts" }
  | {
      kind: "custom-command";
      prompt: string;
      model?: string;
      allowedTools?: string[];
      commandName: string;
      /** Present when the command expands via MCP prompts/get. */
      mcpPrompt?: { server: string; name: string };
      args?: string;
    }
  | { kind: "unknown-command"; name: string };

export interface CommandContext {
  controller: SessionController;
  cwd: string;
}

export interface CommandInfo {
  name: string;
  description: string;
  /** Optional inline argument hint. `[…]` = optional (palette runs immediately). */
  args?: string;
}

// Picker-friendly descriptions shown in the terminal palette. The command SET,
// ordering, scope and kind come from the shared catalog (@codepilot/core); this
// map only overrides the display text for commands whose terminal affordance
// (an interactive ↑↓ picker) is worth spelling out in the menu. Any command not
// listed here falls back to the shared catalog's description.
const TUI_DESCRIPTIONS: Readonly<Record<string, string>> = {
  model: "Pick a model (↑↓ + Enter)",
  think: "Pick thinking intensity; /think follow │ /think default <level>",
  chat: "Switch to chat mode (read-only Q&A)",
  plan: "Show the current plan for this session",
  provider: "Pick a provider preset (↑↓ + Enter)",
  mode: "Pick permission mode (↑↓ + Enter)",
  agent: "Pick collaboration mode (↑↓ + Enter)",
  theme: "Pick a colour palette (↑↓ + Enter)",
  compact: "Trigger compaction",
  resume: "Pick a session to resume (↑↓ + Enter)",
  sessions: "Pick a session to resume (↑↓ + Enter)",
  goal: "Start a long-running goal (prompts for objective)",
  clear: "Start a fresh task: archive prior context (kept on disk) and clear the log",
  export: "Export transcript or invocation ledger (md, html, jsonl, invocations)",
};

// The terminal command list, derived from the shared catalog so the set never
// drifts from what the `commands/list` RPC advertises. Terminal-only commands
// (exit, setup, theme, …) are included here even though the RPC omits them for
// GUI surfaces — the TUI is their only home.
export const COMMANDS: readonly CommandInfo[] = BUILTIN_COMMANDS.map((c) => ({
  name: c.name,
  description: TUI_DESCRIPTIONS[c.name] ?? c.description,
  ...(c.argumentHint ? { args: c.argumentHint } : {}),
}));

const AGENT_MODES: readonly AgentMode[] = ["chat", "plan", "agent"];
const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "auto-edit", "yolo", "auto", "dont-ask"];
const PRESET_NAMES: readonly PermissionPresetName[] = ["safe", "standard", "full-access", "supervised-auto"];
/** Every level core knows; the picker narrows this to the model's own tiers. */
const THINK_CHOICES: readonly ReasoningEffortChoice[] = REASONING_EFFORT_CHOICES;

// Help sections are the only hand-written part left: they decide grouping and
// ordering. The commands themselves, their argument hints and descriptions come
// from the same catalog the palette uses, so a command cannot be listed here and
// missing there. Anything the catalog gains without a section appears under
// "Other" rather than silently dropping out of the help.
const HELP_SECTIONS: readonly { title: string; names: readonly string[] }[] = [
  {
    title: "Model & mode",
    names: ["model", "think", "provider", "agent", "chat", "plan", "mode", "preset", "theme", "vim"],
  },
  {
    title: "Conversation",
    names: ["compact", "retry", "copy", "find", "rename", "rewind", "undo", "redo", "clear"],
  },
  {
    title: "Sessions & goals",
    names: ["sessions", "resume", "goal", "schedule"],
  },
  {
    title: "Project & context",
    names: [
      "init",
      "export",
      "share",
      "tasks",
      "invocations",
      "diff",
      "artifacts",
      "gc-artifacts",
      "mcp",
      "hooks",
      "agents",
      "skills",
      "context",
      "cost",
      "usage",
      "plugins",
    ],
  },
  {
    title: "Terminal",
    names: ["setup", "connect", "web", "remote", "help", "exit"],
  },
];

function commandLabel(c: CommandInfo): string {
  return c.args ? `/${c.name} ${c.args}` : `/${c.name}`;
}

export interface HelpSection {
  title: string;
  items: readonly CommandInfo[];
}

/**
 * The command catalog grouped for display. `renderHelpText` and the help panel
 * both read this, so a command can never be listed in one and missing in the
 * other.
 */
export function helpSections(commands: readonly CommandInfo[] = COMMANDS): HelpSection[] {
  const localized = commands.map((c) => ({ ...c, description: commandDescriptionCopy(c.description) }));
  const byName = new Map(localized.map((c) => [c.name, c]));
  const sections: HelpSection[] = [];
  const placed = new Set<string>();
  for (const section of HELP_SECTIONS) {
    const items = section.names.map((name) => byName.get(name)).filter((c): c is CommandInfo => c !== undefined);
    for (const c of items) placed.add(c.name);
    if (items.length > 0) sections.push({ title: t(section.title), items });
  }
  const rest = localized.filter((c) => !placed.has(c.name));
  if (rest.length > 0) sections.push({ title: t("Other"), items: rest });
  return sections;
}

export function renderHelpText(commands: readonly CommandInfo[] = COMMANDS): string {
  const sections = helpSections(commands);

  // One shared label column keeps every section aligned.
  let labelWidth = 0;
  for (const section of sections) {
    for (const c of section.items) labelWidth = Math.max(labelWidth, commandLabel(c).length);
  }

  const out: string[] = [t("Available commands — optional arguments are shown in [ ]."), ""];
  for (const section of sections) {
    out.push(section.title);
    for (const c of section.items) out.push(`  ${commandLabel(c).padEnd(labelWidth)}  ${c.description}`);
    out.push("");
  }
  out.push(t("Tips"));
  out.push(`  · ${t("Selection commands take an argument to skip the picker: /mode yolo, /agent plan, /theme nord")}`);
  out.push(`  · ${t("Markdown commands in .codepilot/commands/*.md run as /<name> and are not listed above")}`);
  out.push(`  · ${t("/? is an alias for /help, /quit for /exit")}`);
  return out.join("\n");
}

function parseThinkCommand(rest: string): CommandResult {
  const words = rest.toLowerCase().split(/\s+/).filter(Boolean);
  const head = words[0];
  if (!head) return { kind: "pick-think" };
  // `/think follow` drops this model's own entry so it tracks the default.
  if (head === "follow") return { kind: "set-think", choice: undefined };
  // `/think default [level]` sets the habit every model inherits.
  if (head === "default") {
    const level = words[1];
    if (level === undefined || level === "off") {
      return { kind: "set-think-default", effort: undefined };
    }
    if (!THINK_CHOICES.includes(level as ReasoningEffortChoice)) {
      return { kind: "pick-think" };
    }
    return {
      kind: "set-think-default",
      effort: reasoningEffortFromChoice(level as ReasoningEffortChoice),
    };
  }
  if (!THINK_CHOICES.includes(head as ReasoningEffortChoice)) return { kind: "pick-think" };
  return { kind: "set-think", choice: head as ReasoningEffortChoice };
}

function parseDiffCommand(rest: string): CommandResult {
  const parts = rest.split(/\s+/).filter(Boolean);
  const staged = parts.includes("--staged");
  const turn = parts.includes("--turn");
  const path = parts.find((p) => !p.startsWith("--"));
  return {
    kind: "show-diff",
    ...(path !== undefined ? { path } : {}),
    ...(staged ? { staged: true } : {}),
    ...(turn ? { turn: true } : {}),
  };
}

function parseLabelCommand(rest: string): CommandResult {
  // `/label` lists bookmarks; `/label <n> text` bookmarks the nth recent
  // node (same numbering as /branch); `/label <n>` clears it; anything
  // non-numeric bookmarks the current leaf directly.
  const sp = rest.indexOf(" ");
  const first = sp === -1 ? rest : rest.slice(0, sp);
  const n = Number(first);
  const hasIndex = first !== "" && Number.isInteger(n) && n > 0;
  if (hasIndex) {
    const text = sp !== -1 ? rest.slice(sp + 1).trim() : "";
    return { kind: "label", index: n, ...(text ? { text } : {}) };
  }
  return { kind: "label", ...(rest.trim() ? { text: rest.trim() } : {}) };
}

function parsePluginsCommand(rest: string): CommandResult {
  // `/plugins` lists; `/plugins set <name> <key> <value>` writes one
  // userConfig key; `/plugins reset <name> <key>` returns it to the
  // declared default. Values arrive as raw text — type coercion against
  // the plugin's declared schema happens in the handler, where the
  // manifest is known.
  const words = rest.trim().split(/\s+/).filter(Boolean);
  if (words[0] === "set" && words.length >= 4) {
    return {
      kind: "show-plugins",
      configOp: {
        action: "set",
        plugin: words[1],
        key: words[2],
        value: words.slice(3).join(" "),
      },
    };
  }
  if (words[0] === "reset" && words.length === 3) {
    return {
      kind: "show-plugins",
      configOp: { action: "reset", plugin: words[1], key: words[2] },
    };
  }
  return { kind: "show-plugins" };
}

export function runCommand(raw: string, _ctx: CommandContext): CommandResult {
  const trimmed = raw.trim();
  // `!cmd` runs a shell command with its output joining later turns as
  // passive context; `!!cmd` keeps it local-only. Either way the execution
  // itself never starts a turn.
  if (trimmed.startsWith("!") && !trimmed.startsWith("!=")) {
    const bangs = trimmed.startsWith("!!") ? 2 : 1;
    const command = trimmed.slice(bangs).trim();
    if (command.length === 0) {
      return {
        kind: "system",
        text: "Usage: !command (output shared with the agent) · !!command (local only)",
      };
    }
    return { kind: "user-bash", command, excludeFromContext: bangs === 2 };
  }
  // `/browser …` — direct verbs are user-driven control; anything else is a
  // natural-language browser task expanded into a pinned prompt turn.
  if (trimmed === "/browser" || trimmed.startsWith("/browser ")) {
    const task = trimmed.slice("/browser".length).trim();
    if (task.length === 0) {
      return { kind: "system", text: BROWSER_TASK_USAGE };
    }
    if (isBrowserDirectLine(task)) return { kind: "browser-direct", line: task };
    return {
      kind: "submit-prompt",
      text: browserTaskPrompt(task),
      displayAs: `/browser ${task}`,
    };
  }
  if (!trimmed.startsWith("/")) {
    return { kind: "submit-prompt", text: trimmed };
  }
  const parts = trimmed.slice(1).split(/\s+/);
  const cmd = parts[0]?.toLowerCase() ?? "";
  const rest = parts.slice(1).join(" ").trim();

  switch (cmd) {
    case "":
      return { kind: "noop" };
    case "help":
    case "?":
      return { kind: "help", text: renderHelpText() };
    case "connect":
      return { kind: "connect" };
    case "setup":
      return { kind: "setup" };
    case "model": {
      if (rest === "") return { kind: "list-models" };
      return { kind: "set-model", model: rest };
    }
    case "think":
      return parseThinkCommand(rest);
    case "provider": {
      if (rest === "") return { kind: "pick-provider" };
      return { kind: "set-provider", providerId: rest };
    }
    case "mode": {
      if (rest === "") return { kind: "pick-mode" };
      if (!PERMISSION_MODES.includes(rest as PermissionMode)) {
        return { kind: "pick-mode" };
      }
      return { kind: "set-mode", mode: rest as PermissionMode };
    }
    case "preset": {
      if (rest === "") return { kind: "pick-preset" };
      if (!PRESET_NAMES.includes(rest as PermissionPresetName)) {
        return { kind: "pick-preset" };
      }
      return { kind: "set-preset", name: rest as PermissionPresetName };
    }
    case "chat":
      return { kind: "set-agent-mode", mode: "chat" };
    case "agent": {
      if (rest === "") return { kind: "pick-agent" };
      if (!AGENT_MODES.includes(rest as AgentMode)) {
        return { kind: "pick-agent" };
      }
      return { kind: "set-agent-mode", mode: rest as AgentMode };
    }
    case "theme": {
      if (rest === "") return { kind: "pick-theme" };
      if (!listThemeNames().includes(rest)) {
        return { kind: "pick-theme" };
      }
      return { kind: "set-theme", name: rest };
    }
    case "vim":
      return rest === "on" || rest === "off" ? { kind: "set-vim", enabled: rest === "on" } : { kind: "set-vim" };
    case "plan":
      return { kind: "show-plan" };
    case "compact":
      return { kind: "compact", focus: rest || undefined };
    case "retry":
      return { kind: "retry" };
    case "resume": {
      if (rest === "") return { kind: "pick-session" };
      return { kind: "resume", sessionId: rest };
    }
    case "sessions":
      return { kind: "pick-session" };
    case "goal": {
      if (rest === "") return { kind: "pick-goal" };
      return { kind: "goal", objective: rest };
    }
    case "mcp":
      return { kind: "show-mcp" };
    case "hooks":
      return { kind: "show-hooks" };
    case "agents":
      return { kind: "show-agents" };
    case "skills":
      return { kind: "show-skills" };
    case "context": {
      const precise = /(^|\s)(--precise|precise)(\s|$)/.test(rest);
      return { kind: "show-context", precise };
    }
    case "cost":
      return { kind: "show-cost" };
    case "usage":
      return { kind: "show-usage" };
    case "artifacts":
      return { kind: "show-artifacts" };
    case "tree":
      return { kind: "show-tree" };
    case "reload":
      return { kind: "reload" };
    case "login":
      return { kind: "login" };
    case "fork":
      return { kind: "fork" };
    case "clone":
      return { kind: "clone" };
    case "logout":
      return { kind: "logout" };
    case "diff":
      return parseDiffCommand(rest);
    case "branch": {
      const n = Number(rest);
      return {
        kind: "branch",
        index: rest !== "" && Number.isInteger(n) && n > 0 ? n : undefined,
      };
    }
    case "label":
      return parseLabelCommand(rest);
    case "trust": {
      const w = rest.trim().toLowerCase();
      return {
        kind: "trust",
        ...(w === "off" || w === "no" || w === "revoke" ? { revoke: true } : {}),
      };
    }
    case "plugins":
      return parsePluginsCommand(rest);
    case "invocations":
    case "invocation-ledger":
      return { kind: "show-invocations", ...(rest ? { args: rest } : {}) };
    case "tasks":
      return { kind: "show-tasks" };
    case "share":
      return { kind: "share" };
    case "export":
      return { kind: "export", ...parseExportArgs(rest) };
    case "copy":
      return { kind: "copy" };
    case "find":
      return { kind: "find", ...(rest.trim() ? { query: rest.trim() } : {}) };
    case "rename":
      return { kind: "rename", ...(rest.trim() ? { name: rest.trim() } : {}) };
    case "undo":
      return { kind: "undo" };
    case "redo":
      return { kind: "redo" };
    case "rewind": {
      // Bare /rewind (count 0) opens the interactive checkpoint picker; an
      // explicit N rewinds directly, as before.
      const parsed = parseRewindArgs(rest, { emptyCount: 0 });
      return { kind: "rewind", count: parsed.count, files: parsed.files };
    }
    case "init":
      return { kind: "init", force: /\b--force\b/.test(rest) };
    case "web":
      return { kind: "open-web" };
    case "remote":
      return { kind: "remote-qr" };
    case "schedule":
      return { kind: "schedule-list" };
    case "gc-artifacts":
      return { kind: "gc-artifacts" };
    case "clear":
      return { kind: "clear" };
    case "exit":
    case "quit":
      return { kind: "exit" };
    default:
      return { kind: "unknown-command", name: cmd };
  }
}

// Names a custom `.md` command may not shadow: every built-in from the shared
// catalog plus the terminal-only aliases (`?` for help, `quit` for exit) that
// the dispatcher accepts but the catalog does not enumerate.
export const BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set([...BUILTIN_COMMANDS.map((c) => c.name), "?", "quit"]);

export function runCommandWithCustom(raw: string, ctx: CommandContext, customCommands: readonly SlashCommand[]): CommandResult {
  const builtin = runCommand(raw, ctx);
  if (builtin.kind !== "unknown-command") return builtin;
  const resolved = resolveSlashCommand(raw, customCommands);
  if (resolved.ok) {
    return {
      kind: "custom-command",
      prompt: resolved.prompt,
      model: resolved.command.model,
      allowedTools: resolved.command.allowedTools,
      commandName: resolved.command.name,
      args: resolved.args,
      ...(resolved.command.mcpPrompt ? { mcpPrompt: resolved.command.mcpPrompt } : {}),
    };
  }
  if (resolved.reason === "not-a-command") {
    return { kind: "submit-prompt", text: raw.trim() };
  }
  if (resolved.reason === "no-args") {
    // Custom commands that require args: still show usage — they aren't
    // enumerable pickers. Prefer running without args when possible.
    return { kind: "system", text: resolved.message };
  }
  return {
    kind: "system",
    text: `Unknown command: /${resolved.name}. Try /help.`,
  };
}

export function buildCommandList(customCommands: readonly SlashCommand[]): readonly CommandInfo[] {
  const builtinInfos: CommandInfo[] = COMMANDS.map((c) => ({ ...c, description: commandDescriptionCopy(c.description) }));
  const customInfos: CommandInfo[] = customCommands.map((c) => ({
    name: c.name,
    description: c.description || t("(custom command)"),
    args: c.argumentHint,
  }));
  return [...builtinInfos, ...customInfos];
}

export function isCommand(input: string): boolean {
  return input.trim().startsWith("/");
}

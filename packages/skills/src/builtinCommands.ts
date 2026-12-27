// Shared catalog of built-in slash commands: the cross-surface source of truth
// for the `/` menu (TUI + `commands/list` RPC). Axes: `scope` ("shared" /
// "tui-only") and `kind` ("local" / "prompt").

type BuiltinCommandScope = "shared" | "tui-only";

/** Whether running a command performs a local client action ("local") or
 * expands into a model prompt turn ("prompt"). Every built-in is "local";
 * custom markdown commands are "prompt". */
type CommandKind = "local" | "prompt";

export interface BuiltinCommand {
  name: string;
  description: string;
  /** Short argument hint shown in the menu, e.g. "[provider/model]". */
  argumentHint?: string;
  scope: BuiltinCommandScope;
  /** Built-ins are always a local client action. */
  kind: CommandKind;
}

export const BUILTIN_COMMANDS: readonly BuiltinCommand[] = [
  {
    name: "help",
    description: "Show available commands",
    scope: "shared",
    kind: "local",
  },
  {
    name: "model",
    description: "Pick a model",
    argumentHint: "[provider/model]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "provider",
    description: "Open provider / model settings",
    scope: "shared",
    kind: "local",
  },
  {
    name: "agent",
    description: "Pick collaboration mode",
    argumentHint: "[chat|plan|agent]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "chat",
    description: "Switch to chat mode",
    scope: "shared",
    kind: "local",
  },
  {
    name: "plan",
    description: "Switch to plan mode",
    scope: "shared",
    kind: "local",
  },
  {
    name: "compact",
    description: "Compact the conversation to free context",
    scope: "shared",
    kind: "local",
  },
  {
    name: "retry",
    description: "Send the last prompt again",
    scope: "shared",
    kind: "local",
  },
  {
    name: "sessions",
    description: "Open the session list",
    scope: "shared",
    kind: "local",
  },
  {
    name: "clear",
    description: "Start a fresh task: archive prior context and clear the log",
    scope: "shared",
    kind: "local",
  },
  {
    name: "mcp",
    description: "Open connectors / MCP settings",
    scope: "shared",
    kind: "local",
  },
  {
    name: "skills",
    description: "Open skills settings",
    scope: "shared",
    kind: "local",
  },
  {
    name: "context",
    description: "Show context window usage",
    scope: "shared",
    kind: "local",
  },
  {
    name: "plugins",
    description: "Open plugins settings",
    scope: "shared",
    kind: "local",
  },
  {
    name: "undo",
    description: "Undo last agent file edits",
    scope: "shared",
    kind: "local",
  },
  {
    name: "redo",
    description: "Redo last undone file edits",
    scope: "shared",
    kind: "local",
  },
  {
    name: "rewind",
    description: "Rewind the conversation (and its file edits); bare /rewind opens a checkpoint picker",
    argumentHint: "[n] [--keep-files]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "schedule",
    description: "Open scheduled / idle tasks",
    scope: "shared",
    kind: "local",
  },
  {
    name: "mode",
    description: "Pick permission mode",
    argumentHint: "[ask|auto-edit|yolo|auto|dont-ask]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "preset",
    description: "Pick a permission preset (mode + sandbox)",
    argumentHint: "[safe|standard|full-access|supervised-auto]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "resume",
    description: "Pick a session to resume",
    argumentHint: "[session-id]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "goal",
    description: "Start a long-running goal",
    argumentHint: "[objective]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "hooks",
    description: "Show configured hooks",
    scope: "shared",
    kind: "local",
  },
  {
    name: "agents",
    description: "Show custom sub-agents",
    scope: "shared",
    kind: "local",
  },
  {
    name: "invocations",
    description: "Show tool invocation diagnostics",
    scope: "shared",
    kind: "local",
  },
  {
    name: "tasks",
    description: "Open background sub-agent tasks",
    scope: "shared",
    kind: "local",
  },
  {
    name: "export",
    description: "Export session transcript or invocation ledger",
    argumentHint: "[md|jsonl|invocations] [path]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "share",
    description: "Share the session as a secret gist (needs the gh CLI, logged in)",
    scope: "shared",
    kind: "local",
  },
  {
    name: "init",
    description: "Scaffold AGENTS.md for this project",
    argumentHint: "[--force]",
    scope: "shared",
    kind: "local",
  },
  {
    name: "gc-artifacts",
    description: "Reclaim unreferenced spilled artifacts for this project",
    scope: "shared",
    kind: "local",
  },
  {
    name: "browser",
    description: "Control the browser — direct verbs, or a natural-language task for the agent",
    argumentHint: "<task|verb>",
    scope: "shared",
    kind: "local",
  },
  {
    name: "theme",
    description: "Pick a colour palette",
    argumentHint: "[default|nord|solarized|high-contrast]",
    scope: "shared",
    kind: "local",
  },
  // Terminal-only — not advertised via RPC to web/IDE.
  {
    name: "diff",
    description: "Review uncommitted changes (whole tree, --staged, or --turn)",
    argumentHint: "[path] [--staged] [--turn]",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "cost",
    description: "Show estimated session cost (USD)",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "usage",
    description: "Show session token usage",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "clone",
    description: "Clone this session into a full copy",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "fork",
    description: "Fork this session at a chosen message",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "login",
    description: "Sign in to a subscription provider (OAuth)",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "logout",
    description: "Remove a subscription provider credential",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "reload",
    description: "Reload skills, commands, keybindings and MCP servers from disk",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "tree",
    description: "Pick a branch from the session fork tree",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "branch",
    description: "Move the leaf within this session (in-file branch)",
    argumentHint: "[n]",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "think",
    description: "Pick thinking intensity",
    argumentHint: "[off|minimal|low|medium|high|xhigh|max|follow|default <level>]",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "setup",
    description: "Run the first-run setup guide (provider · search · images)",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "connect",
    description: "Interactively add a model provider (API key)",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "vim",
    description: "Toggle vim key bindings in the input box",
    argumentHint: "[on|off]",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "copy",
    description: "Copy the last assistant reply to the clipboard",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "rename",
    description: "Rename this session in /resume and session lists",
    argumentHint: "[name]",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "find",
    description: "Search this session's transcript; repeat to cycle older matches",
    argumentHint: "[query]",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "web",
    description: "Open the web UI in your browser (shares this session)",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "remote",
    description: "Mint a one-time QR for phone remote control",
    scope: "tui-only",
    kind: "local",
  },
  {
    name: "exit",
    description: "Exit CodePilot",
    scope: "tui-only",
    kind: "local",
  },
];

/** Built-in commands meaningful on every surface (RPC advertises these). */
export function sharedBuiltinCommands(): BuiltinCommand[] {
  return BUILTIN_COMMANDS.filter((c) => c.scope === "shared");
}

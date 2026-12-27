/** A discovered slash command (markdown file or synthetic MCP prompt). */
export interface SlashCommand {
  /** Command name (file name without `.md`). Lowercase, kebab/snake case. */
  name: string;
  /** One-line description for the autocomplete menu. */
  description: string;
  /** Optional argument hint, e.g. `<issue-number>`. */
  argumentHint?: string | undefined;
  /** Optional list of tool names to pre-approve for this turn only. */
  allowedTools?: string[] | undefined;
  /** Optional model override for this turn ("inherit" keeps the session model). */
  model?: string | undefined;
  /** Absolute path to the .md file on disk. Empty for synthetic MCP prompts. */
  path: string;
  /** Which source this command came from. */
  source: SlashCommandSource;
  /** Full markdown body (frontmatter stripped). Used as the prompt template. */
  body: string;
  /** When set, this command expands via MCP `prompts/get` instead of a body. */
  mcpPrompt?: { server: string; name: string } | undefined;
}

export type SlashCommandSource = "project" | "user" | "builtin" | "plugin" | "mcp";

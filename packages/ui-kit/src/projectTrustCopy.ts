/** Wording for the project trust question, shared by every client. */
export const PROJECT_TRUST_COPY = {
  question: "Trust this project?",
  explanation:
    "It contains config, hooks, MCP servers, skills or instruction files that can run commands and steer the agent. " +
    "They stay off until you trust it. Its deny and ask rules always apply.",
  broadFolder: "This is a very broad folder. Trusting it does not cover the projects inside it.",
  commandGrants: "Its slash commands approve these tools for one turn:",
  trust: "Trust project",
  trustDetail: "Remembered for every session in this project.",
  decline: "Open without its files",
  declineDetail: "Remembered. You can change this later.",
  later: "Decide later",
  laterDetail: "Its files stay off, and you are asked again next time.",
  exit: "Exit",
  trusted: "Project trusted. Its files are loaded.",
  declined: "Project not trusted. Its files are not loaded.",
  nothingToDecide: "This project has no files that need trust.",
} as const;

export const IGNORED_PROJECT_SETTING_REASONS = {
  "user-only": "only your own config can set this",
  untrusted: "applies once the project is trusted",
  invalid: "invalid value",
  "env-reference": "project files cannot read environment variables",
  "name-taken": "you already have a server with this name",
} as const;

export function projectTrustFailedCopy(error: unknown): string {
  return `Could not change project trust: ${error instanceof Error ? error.message : String(error)}`;
}

export function ignoredProjectSettingsCopy(
  ignored: readonly {
    source: string;
    settings: readonly {
      path: string;
      reason: keyof typeof IGNORED_PROJECT_SETTING_REASONS;
    }[];
  }[],
): string | undefined {
  if (ignored.length === 0) return undefined;
  const parts = ignored.map(
    ({ source, settings }) => `${source}: ${settings.map((s) => `${s.path} (${IGNORED_PROJECT_SETTING_REASONS[s.reason]})`).join(", ")}`,
  );
  return `These project settings were not applied: ${parts.join("; ")}`;
}

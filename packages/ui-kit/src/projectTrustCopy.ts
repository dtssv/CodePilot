import { t } from "./locale.js";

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
  revoke: "Revoke trust",
  nothingToDecide: "This project has no files that need trust.",
} as const;

export type ProjectTrustCopy = Record<keyof typeof PROJECT_TRUST_COPY | "header", string>;

/** Locale-aware project trust wording for client render paths. */
export function projectTrustCopy(): ProjectTrustCopy {
  return {
    header: t("Project trust"),
    question: t(PROJECT_TRUST_COPY.question),
    explanation: t(PROJECT_TRUST_COPY.explanation),
    broadFolder: t(PROJECT_TRUST_COPY.broadFolder),
    commandGrants: t(PROJECT_TRUST_COPY.commandGrants),
    trust: t(PROJECT_TRUST_COPY.trust),
    trustDetail: t(PROJECT_TRUST_COPY.trustDetail),
    decline: t(PROJECT_TRUST_COPY.decline),
    declineDetail: t(PROJECT_TRUST_COPY.declineDetail),
    later: t(PROJECT_TRUST_COPY.later),
    laterDetail: t(PROJECT_TRUST_COPY.laterDetail),
    exit: t(PROJECT_TRUST_COPY.exit),
    trusted: t(PROJECT_TRUST_COPY.trusted),
    declined: t(PROJECT_TRUST_COPY.declined),
    revoke: t(PROJECT_TRUST_COPY.revoke),
    nothingToDecide: t(PROJECT_TRUST_COPY.nothingToDecide),
  };
}

export const IGNORED_PROJECT_SETTING_REASONS = {
  "user-only": "only your own config can set this",
  untrusted: "applies once the project is trusted",
  invalid: "invalid value",
  "env-reference": "project files cannot read environment variables",
  "name-taken": "you already have a server with this name",
} as const;

export function projectTrustFailedCopy(error: unknown): string {
  return t("Could not change project trust: {error}").replaceAll("{error}", error instanceof Error ? error.message : String(error));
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

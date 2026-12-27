import type { QuestionSource } from "@codepilot/contracts/permissions.js";
import { t } from "./locale.js";

/** Title line for a structured question card. MCP elicitation names the
 * asking server so it cannot be read as a CodePilot-originated prompt. */
export function questionSourceCopy(source?: QuestionSource): string {
  if (source?.kind === "mcp") return t('MCP server "{name}" is asking', { name: source.server });
  return t("The agent is asking");
}

/** User-facing copy for the `/` command and `@` mention menus, shared by
 * every client so both menus localize through the same table. */

import { t } from "./locale.js";

export type CompletionCategory = "file" | "dir" | "mcp" | "git" | "skill";

const CATEGORY_LABELS: Record<CompletionCategory, string> = {
  file: "Files",
  dir: "Folders",
  mcp: "MCP",
  git: "Git",
  skill: "Skills",
};

const CATEGORY_DETAILS: Record<CompletionCategory, string> = {
  file: "reference a file",
  dir: "reference a directory",
  mcp: "an MCP resource",
  git: "a changed file",
  skill: "a skill",
};

export function completionCategoryLabel(kind: string): string {
  return t(CATEGORY_LABELS[kind as CompletionCategory] ?? kind);
}

export function completionCategoryDetail(kind: string): string {
  return t(CATEGORY_DETAILS[kind as CompletionCategory] ?? kind);
}

export function completionKindBadge(kind: string): string {
  return t(kind);
}

export function commandSourceBadge(source: string): string {
  return t(source);
}

/** One command row's description: built-in descriptions localize, while
 * user-authored markdown/MCP commands keep their own text. */
export function commandDescriptionCopy(description: string, source?: string): string {
  return source === undefined || source === "builtin" ? t(description) : description;
}

/** Detail column for an `@` candidate. The server emits the literal
 * `"directory"` for folders; other details are paths, status codes, or
 * user-authored skill descriptions and pass through unchanged. */
export function completionCandidateDetail(kind: string, detail: string | undefined): string | undefined {
  if (detail === undefined) return kind === "dir" ? t("open folder") : undefined;
  if (detail === "directory") return t("directory");
  return detail;
}

export function completionMoreMatches(): string {
  return t("More matches — keep typing or open a folder");
}

// Search-triggered expansion: decide whether a folded tool step contains the
// active find query anywhere in its searchable text — name, serialized input,
// result body or live-output tail. While the in-conversation find bar has a
// query, groups and items with a match force themselves open so the DOM find
// pass can see (and highlight, and scroll to) the hit; when the bar closes,
// the folds resume their prior state untouched.

import type { ToolSkeleton } from "@codepilot/ui-kit";

/** Serialize tool input for matching without ever throwing — circular refs
 * and exotic values degrade to an empty corpus rather than breaking search. */
function inputText(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
}

/** True when `query` appears anywhere in the tool's searchable corpus.
 * Empty queries never match — expansion is opt-in per keystroke, not a
 * default state. */
export function toolMatchesQuery(
  tool: Pick<ToolSkeleton, "name" | "input" | "result" | "liveOutput">,
  query: string,
  caseSensitive: boolean,
): boolean {
  if (query === "") return false;
  const corpus = [tool.name, inputText(tool.input), tool.result ?? "", tool.liveOutput?.tail ?? ""].join("\n");
  if (caseSensitive) return corpus.includes(query);
  return corpus.toLowerCase().includes(query.toLowerCase());
}

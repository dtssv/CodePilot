import type { RefRecord } from "./refs.js";
import type { SnapshotNode } from "./types.js";

/** Render a raw extraction into the model-facing tree text. Lines carry the
 * model-facing refs (`e<number>`), never backend keys — the backend locator
 * vocabulary must not leak into model context, because the model should only
 * ever act through generation-validated refs. */
export function renderSnapshotText(
  nodes: SnapshotNode[],
  refs: RefRecord[],
  maxChars: number,
): { text: string; fullText: string; truncated: boolean } {
  const lines: string[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const ref = refs[i];
    const indent = "  ".repeat(Math.min(node.depth, 12));
    const refPart = ref ? ` [${ref.ref}]` : "";
    const name = node.name ? ` "${node.name.replace(/"/g, "'")}"` : "";
    lines.push(`${indent}${node.role}${name}${refPart}`);
  }
  const full = lines.join("\n");
  if (full.length <= maxChars) return { text: full, fullText: full, truncated: false };
  const half = Math.floor(maxChars / 2);
  const head = full.slice(0, half);
  const tail = full.slice(full.length - half);
  const omitted = full.length - head.length - tail.length;
  return {
    text: `${head}\n[… ${omitted} characters elided — full snapshot spilled to artifact …]\n${tail}`,
    fullText: full,
    truncated: true,
  };
}

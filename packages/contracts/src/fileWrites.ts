// File-write accounting vocabulary shared by producers (code_mode nested
// execution), the compaction file ledger, and client change-list projections.
// The set is the single enumeration of built-in tools whose successful
// execution writes workspace files; consumers must not re-enumerate it.

/** Built-in tools whose successful execution writes workspace files.
 * `image_gen` writes output files whose paths are only fully known from its
 * result; its input `path` is a best-effort extraction target like the rest. */
export const FILE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "notebook_edit",
  "image_gen",
]);

/** One file-writing nested invocation, in the same `{tool, input}` shape a
 * top-level `tool_call` event carries, so consumers can reuse their existing
 * per-tool extraction unchanged. */
export interface FileWriteManifestEntry {
  tool: string;
  input: unknown;
}

/** Read the `filesWritten` manifest off a tool result's structuredContent,
 * tolerating absent or malformed payloads (older sessions, non-code_mode
 * tools). Never throws; malformed entries are dropped rather than failing
 * the consumer. */
export function readFilesWrittenManifest(
  structuredContent: unknown,
): FileWriteManifestEntry[] {
  if (!structuredContent || typeof structuredContent !== "object") return [];
  const fw = (structuredContent as Record<string, unknown>).filesWritten;
  if (!Array.isArray(fw)) return [];
  const out: FileWriteManifestEntry[] = [];
  for (const entry of fw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    if (typeof e.tool === "string" && "input" in e) {
      out.push({ tool: e.tool, input: e.input });
    }
  }
  return out;
}

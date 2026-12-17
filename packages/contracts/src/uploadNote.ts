// Canonical model-facing rendering of uploaded-file metadata. The workspace
// package owns materialization; this projection is part of the wire/domain
// vocabulary so transcript construction does not depend on workspace services.

import type { SavedUpload } from "./blocks.js";

export function formatUploadNote(files: SavedUpload[]): string {
  if (files.length === 0) return "";
  const lines = files.map(
    (f) =>
      `- \`${f.path}\` (${f.mediaType || "file"}, ${f.bytes.toLocaleString()} bytes)`,
  );
  return (
    "Attached files (saved under `~/.codepilot/projects/…/uploads/` — use `read_file` / `bash` / `read_image` as needed):\n" +
    lines.join("\n")
  );
}

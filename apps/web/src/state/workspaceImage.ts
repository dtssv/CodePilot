/** Fetch one workspace image's bytes for inline transcript previews.
 *
 * Returns null when the read does not yield a complete decodable image:
 * non-image files, missing files (the caller catches), and truncated reads —
 * a partial base64 payload decodes to a corrupt rendering, so a completed
 * image job whose file exceeds the read cap shows its paths in the notice
 * text rather than a broken thumbnail. */

import type { CodepilotClient } from "../protocol/client.js";

export async function fetchWorkspaceImageData(
  client: CodepilotClient,
  path: string,
  cwd?: string,
): Promise<{ mediaType: string; base64: string } | null> {
  const result = await client.readWorkspace(path, cwd);
  if (result.encoding !== "base64" || result.truncated) return null;
  if (!result.mediaType?.startsWith("image/")) return null;
  return { mediaType: result.mediaType, base64: result.content };
}

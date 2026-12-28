import { pathToFileURL } from "node:url";

/** File URL for a native/Vitest dynamic import. Node's pathToFileURL
 * percent-encodes characters such as `~`, spaces and non-ASCII text, and
 * Vite's SSR module runner (used by Vitest) strips `file:` without decoding
 * them, so the module fails to resolve on paths like Windows 8.3 temp dirs
 * (`RUNNER~1`). decodeURI restores those characters while leaving reserved
 * escapes (`#`, `?`, `%`) intact for Node's URL parser. */
export function importFileUrl(filePath: string): string {
  return decodeURI(pathToFileURL(filePath).href);
}

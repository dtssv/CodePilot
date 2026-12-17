// Workspace-relativization of tool-call path arguments: path-scoped rules
// match against workspace-relative POSIX paths, while tools receive whatever
// the model wrote — absolute paths inside the workspace collapse to relative,
// anything outside stays absolute and simply never matches a project glob.

import { isAbsolute, relative, resolve } from "node:path";

/** Normalize one touched path to workspace-relative POSIX form. */
export function relativizeTouchedPath(cwd: string, raw: string): string {
  let rel: string;
  if (isAbsolute(raw)) {
    rel = relative(cwd, raw);
  } else {
    rel = relative(cwd, resolve(cwd, raw));
  }
  if (rel === "") rel = ".";
  // Unified separators so globs are platform-independent in the transcript.
  return rel.split("\\").join("/");
}

// Posix-separator normalization for portable, workspace-relative path
// references. Anything the model, a session log, or a wire payload consumes
// as a *relative reference* uses forward slashes on every platform: Windows
// file APIs accept them universally, while the reverse (backslashes inside
// POSIX shells — including git-bash and the WSL sandbox dialect) mangles
// escaping and breaks the reference. Absolute paths stay platform-native —
// they describe a real location on this machine and posix-ifying them would
// be wrong. Pure string operation: the input is already a relative path.

/** Convert a relative path's separators to forward slashes. */
export function toPosixPath(rel: string): string {
  return rel.replaceAll("\\", "/");
}

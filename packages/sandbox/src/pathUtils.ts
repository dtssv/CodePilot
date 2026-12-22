import { resolve, sep } from "node:path";

// Shared path helpers for the sandbox policy modules — internal,
// not part of the policy.ts public surface.

export function join2(...parts: string[]): string {
  return parts.join(sep);
}

export function normPath(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" || process.platform === "darwin"
    ? r.toLowerCase()
    : r;
}

export function isUnder(path: string, root: string): boolean {
  const p = normPath(path);
  const r = normPath(root);
  if (p === r) return true;
  return p.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Translate a Windows path (C:\foo\bar) to its WSL mount (/mnt/c/foo/bar). */
export function winPathToWsl(p: string): string {
  const m = p.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!m) return p.replace(/\\/g, "/");
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`;
}

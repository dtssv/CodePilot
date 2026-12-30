import { isAbsolute, resolve, sep } from "node:path";

// Shared path helpers for the sandbox policy modules — internal, not part of
// the policy.ts public surface.

export function join2(...parts: string[]): string {
  return parts.join(sep);
}

/** Translate a WSL mount path (/mnt/c/Users/x) back to its Windows host path
 * (C:\Users\x) on Windows. On non-Windows hosts this is the identity. */
export function wslMountToHostPath(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return p;
  const m = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(p);
  if (!m) return p;
  const rest = (m[2] ?? "").replace(/\//g, "\\");
  return `${m[1]!.toUpperCase()}:\\${rest}`;
}

/** Resolve a path for host-side checks, translating WSL `/mnt/<drive>/...`
 * paths on Windows before joining a relative path against `base`. */
export function resolveHostPath(inputPath: string, base?: string): string {
  const hostPath = wslMountToHostPath(inputPath);
  if (isAbsolute(hostPath)) return resolve(hostPath);
  return resolve(base ?? process.cwd(), hostPath);
}

export function normPath(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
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

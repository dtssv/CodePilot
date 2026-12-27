// Shared install-name gate for skills, plugins, and custom agents. A name is
// a single directory entry: anything that can walk out of the install root,
// alias another entry by case fold, or follow a symlink is rejected before
// any delete or replace.

import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const INSTALL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function folded(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

/** Reject names that are not a single safe directory entry. */
export function assertInstallName(name: string): string {
  const trimmed = name.trim();
  const fold = folded(trimmed);
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    fold === "." ||
    fold === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    trimmed.includes(":") ||
    !INSTALL_NAME.test(trimmed)
  ) {
    throw new Error(`unsafe install name: ${name}`);
  }
  return trimmed;
}

async function directChild(root: string, name: string): Promise<string> {
  const safe = assertInstallName(name);
  const logicalRoot = resolve(root);
  const target = join(logicalRoot, safe);
  if (dirname(target) !== logicalRoot || basename(target) !== safe) {
    throw new Error(`unsafe install name: ${name}`);
  }
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return target;
  }
  let entries: string[] = [];
  try {
    entries = await readdir(rootReal);
  } catch {
    entries = [];
  }
  const collision = entries.find((entry) => folded(entry) === folded(safe) && entry !== safe);
  if (collision) throw new Error(`unsafe install name: ${name}`);
  return target;
}

/** Resolve an install destination that must be a direct child of `root`. */
export async function installChildPath(root: string, name: string): Promise<string> {
  return directChild(root, name);
}

/** Delete only a direct, non-symlink child of `root`. Returns false when absent. */
export async function removeDirectChild(root: string, name: string): Promise<boolean> {
  const target = await directChild(root, name);
  let st: Awaited<ReturnType<typeof lstat>>;
  try {
    st = await lstat(target);
  } catch {
    return false;
  }
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) throw new Error(`unsafe install name: ${name}`);
  const real = await realpath(target);
  if (dirname(real) !== rootReal && real !== join(rootReal, assertInstallName(name))) {
    throw new Error(`unsafe install name: ${name}`);
  }
  await rm(target, { recursive: true, force: true });
  return true;
}

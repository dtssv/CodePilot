import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { getLocalConfigPath, getRepoConfigPath, getUserConfigPath } from "@codepilot/platform/configPaths.js";
import lockfile from "proper-lockfile";
import type { RuleBuckets, RuleEffect } from "./permissionEngine.js";

/**
 * In-process serialization of rule writes per config path. persistRule and
 * removePersistedRule are read-modify-write cycles: without a queue, two
 * concurrent "Always" approvals in one process interleave read→write→read→write
 * and the second overwrite silently drops the first rule.
 */
const writeQueues = new Map<string, Promise<unknown>>();

async function serialized<T>(path: string, work: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(path) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => withConfigFileLock(path, work));
  writeQueues.set(path, run);
  try {
    return await run;
  } finally {
    if (writeQueues.get(path) === run) writeQueues.delete(path);
  }
}

/**
 * Cross-process mutual exclusion for the read-modify-write cycle, so two
 * agents (or an agent and a concurrent CLI) approving rules into the same
 * config file cannot silently drop each other's rule. mkdir-based locking is
 * atomic on every supported platform; stale locks from crashed processes are
 * broken automatically after the staleness window. The atomic rename keeps the
 * file itself intact regardless — the lock protects rule merge ordering, not
 * file integrity.
 */
async function withConfigFileLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  // The lock targets the config path and must exist to be locked; a missing
  // config file is semantically an empty one, so seed it atomically (wx —
  // loser's EEXIST is fine) before locking.
  await mkdir(join(path, ".."), { recursive: true });
  try {
    await writeFile(path, "{}\n", { encoding: "utf-8", flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const release = await lockfile.lock(path, {
    realpath: false,
    stale: 10_000,
    retries: { retries: 10, minTimeout: 20, maxTimeout: 250 },
  });
  try {
    return await work();
  } finally {
    await release().catch(() => {});
  }
}

/**
 * Persist a rule into `permissions.<effect>` in a config file. Merges with
 * existing content; creates when missing. Throws on malformed JSON.
 * @param scope "repo" for this project only, "user" for every project. Both
 * are files of the user's own; the project's config file is never written.
 */
export async function persistRule(cwd: string, rule: string, effect: RuleEffect = "allow", scope: "repo" | "user" = "repo"): Promise<string> {
  const path = configPathFor(cwd, scope);
  return serialized(path, () => persistRuleSerialized(path, rule, effect));
}

async function persistRuleSerialized(path: string, rule: string, effect: RuleEffect): Promise<string> {
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`cannot persist rule: ${path} is not valid JSON`);
    }
  }
  const perms = (json.permissions ?? {}) as Record<string, unknown>;
  const list = Array.isArray(perms[effect]) ? (perms[effect] as string[]) : [];
  if (!list.includes(rule)) list.push(rule);
  perms[effect] = list;
  json.permissions = perms;
  await mkdir(join(path, ".."), { recursive: true });
  // Atomic replace (temp + fsync + rename, mode 0600 — the file carries allow
  // rules, and a torn or world-readable rule file is a security surface, same
  // class as the session JSONL) — never a half-written config after a crash.
  await atomicWriteFile(path, `${JSON.stringify(json, null, 2)}\n`, "utf-8");
  return path;
}

function configPathFor(cwd: string, scope: "repo" | "user"): string {
  return scope === "user" ? getUserConfigPath() : getLocalConfigPath(cwd);
}

/** Files that hold a scope's rules. The project's own file counts for "repo":
 * its rules are in force too, so they must be visible and removable. */
function ruleFilesFor(cwd: string, scope: "repo" | "user"): string[] {
  const own = configPathFor(cwd, scope);
  return scope === "user" ? [own] : [own, getRepoConfigPath(cwd)];
}

/**
 * Remove a persisted rule from `permissions.<effect>` in the scope's config
 * file. Returns true when a rule was removed, false when it was not present (or
 * the file is missing). Mirrors {@link persistRule}; throws on malformed JSON.
 */
export async function removePersistedRule(cwd: string, rule: string, effect: RuleEffect = "allow", scope: "repo" | "user" = "repo"): Promise<boolean> {
  let removed = false;
  for (const path of ruleFilesFor(cwd, scope)) {
    // Locking creates the file, and a removal must not leave one behind.
    if (!existsSync(path)) continue;
    if (await serialized(path, () => removePersistedRuleSerialized(path, rule, effect))) removed = true;
  }
  return removed;
}

async function removePersistedRuleSerialized(path: string, rule: string, effect: RuleEffect): Promise<boolean> {
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`cannot edit rules: ${path} is not valid JSON`);
  }
  const perms = (json.permissions ?? {}) as Record<string, unknown>;
  const list = Array.isArray(perms[effect]) ? (perms[effect] as string[]) : [];
  const next = list.filter((r) => r !== rule);
  if (next.length === list.length) return false;
  perms[effect] = next;
  json.permissions = perms;
  await atomicWriteFile(path, `${JSON.stringify(json, null, 2)}\n`, "utf-8");
  return true;
}

/** The persisted permission rules in a scope's config file (empty when the file
 * is missing). Throws on malformed JSON. */
export async function listPersistedRules(cwd: string, scope: "repo" | "user" = "repo"): Promise<RuleBuckets> {
  const lists = await Promise.all(ruleFilesFor(cwd, scope).map(rulesIn));
  const union = (effect: RuleEffect): string[] => [...new Set(lists.flatMap((l) => l[effect]))];
  return { allow: union("allow"), ask: union("ask"), deny: union("deny") };
}

async function rulesIn(path: string): Promise<RuleBuckets> {
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { allow: [], ask: [], deny: [] };
    }
    throw new Error(`cannot read rules: ${path} is not valid JSON`);
  }
  const perms = (json.permissions ?? {}) as Record<string, unknown>;
  const pick = (k: RuleEffect): string[] => (Array.isArray(perms[k]) ? (perms[k] as string[]).filter((r) => typeof r === "string") : []);
  return { allow: pick("allow"), ask: pick("ask"), deny: pick("deny") };
}

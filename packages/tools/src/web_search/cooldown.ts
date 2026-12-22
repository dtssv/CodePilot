// Workspace-scoped web_search health ledger. It stores only provider identity,
// status class and timing — never the query — so cooldowns survive restarts and
// are shared by sessions in the same workspace without expanding data exposure.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import { atomicWriteFile } from "@codepilot/paths/atomicWrite.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";
import { classifySearchError, SearchProviderError, type SearchErrorKind } from "./types.js";
import { searchBackendHosts, type ResolvedSearchBackend } from "./backend.js";

/** Classify a failure in the context of the backend that produced it. A
 * keyless endpoint cannot have a credential fault: auth-looking blocks
 * and unparseable aggregate scraper failures are free-path exhaustion. An
 * MCP tool-level error means the endpoint answered but declined the search
 * — exhausted free allowance without a key, most often exhausted credits
 * with one — so it cools down as exhaustion/quota instead of looping back
 * onto the same lane at the 5xx backoff cadence. */
export function classifyBackendSearchError(
  backend: ResolvedSearchBackend,
  err: unknown,
): ReturnType<typeof classifySearchError> {
  const classified = classifySearchError(err);
  if (
    !backend.apiKey &&
    (classified.kind === "auth" ||
      (backend.provider === "duckduckgo" && classified.kind === "unknown"))
  ) {
    return { ...classified, kind: "keyless-exhaustion" };
  }
  if (
    err instanceof SearchProviderError &&
    err.mcpToolError === true &&
    (classified.kind === "server" || classified.kind === "unknown")
  ) {
    return { ...classified, kind: backend.apiKey ? "quota" : "keyless-exhaustion" };
  }
  return classified;
}

export interface SearchCooldownEntry {
  until: number;
  kind: SearchErrorKind;
  reason: string;
  failures: number;
  updatedAt: number;
}

type Ledger = Record<string, SearchCooldownEntry>;

function ledgerPath(cwd: string): string {
  return projectStatePath(cwd, "web-search-cooldowns.json");
}

/** Stable credential/backend identity. The key hash prevents accidentally
 * applying one credential's health to another while never persisting the key. */
export function searchBackendKey(backend: ResolvedSearchBackend): string {
  const cred = createHash("sha256")
    .update(`${backend.apiKey ?? ""}\0${backend.cx ?? ""}\0${backend.endpoint ?? ""}`)
    .digest("hex")
    .slice(0, 16);
  const hosts = searchBackendHosts(backend).join(",");
  return `${backend.provider}:${backend.engineId ?? ""}:${hosts}:${cred}`;
}

async function readLedger(cwd: string): Promise<Ledger> {
  try {
    const parsed = JSON.parse(await readFile(ledgerPath(cwd), "utf-8")) as Ledger;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function writeLedger(cwd: string, ledger: Ledger): Promise<void> {
  try {
    const path = ledgerPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    await atomicWriteFile(path, JSON.stringify(ledger, null, 2), "utf-8");
  } catch {
    // Health state is an optimization; search must never fail because it cannot persist.
  }
}

export async function activeSearchCooldowns(
  cwd: string,
  backends: ResolvedSearchBackend[],
  now = Date.now(),
): Promise<Map<string, SearchCooldownEntry & { backendKey: string }>> {
  const ledger = await readLedger(cwd);
  const out = new Map<string, SearchCooldownEntry & { backendKey: string }>();
  for (const backend of backends) {
    const key = searchBackendKey(backend);
    const row = ledger[key];
    if (row && row.until > now) out.set(key, { ...row, backendKey: key });
  }
  return out;
}

function cooldownMs(kind: SearchErrorKind, retryAfterMs: number | undefined, failures: number): number {
  if (retryAfterMs !== undefined) return retryAfterMs;
  switch (kind) {
    case "auth":
      return 24 * 60 * 60 * 1000;
    case "quota":
    case "keyless-exhaustion":
      return 15 * 60 * 1000;
    case "rate-limit":
      return 60 * 1000;
    case "server":
    case "network":
      return Math.min(30_000 * 2 ** Math.max(0, failures - 1), 5 * 60 * 1000);
    default:
      return 0;
  }
}

/** Record an auto-mode failure. Config/unknown tool errors do not create a
 * cooldown: they are deterministic input/configuration faults, not provider health. */
export async function recordSearchFailure(
  cwd: string,
  backend: ResolvedSearchBackend,
  err: unknown,
  now = Date.now(),
): Promise<void> {
  const cls = classifyBackendSearchError(backend, err);
  const key = searchBackendKey(backend);
  const ledger = await readLedger(cwd);
  const prior = ledger[key];
  const failures = (prior?.failures ?? 0) + 1;
  const ms = cooldownMs(cls.kind, cls.retryAfterMs, failures);
  if (ms <= 0) return;
  ledger[key] = {
    until: now + ms,
    kind: cls.kind,
    reason: err instanceof Error ? err.message : String(err),
    failures,
    updatedAt: now,
  };
  // Opportunistically prune expired rows so the file remains small.
  for (const [k, row] of Object.entries(ledger)) if (row.until <= now) delete ledger[k];
  await writeLedger(cwd, ledger);
}

export async function recordSearchSuccess(cwd: string, backend: ResolvedSearchBackend): Promise<void> {
  const key = searchBackendKey(backend);
  const ledger = await readLedger(cwd);
  if (!(key in ledger)) return;
  delete ledger[key];
  await writeLedger(cwd, ledger);
}

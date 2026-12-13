import type { Event } from "@codepilot/contracts/events.js";
import { SESSION_FORMAT_VERSION } from "@codepilot/contracts/session.js";

export { SESSION_FORMAT_VERSION } from "@codepilot/contracts/session.js";

interface SessionMigrationStep {
  from: number;
  to: number;
  migrate(events: Event[]): Event[];
}

export class UnsupportedSessionVersionError extends Error {
  readonly fileVersion: number;
  readonly supportedVersion: number;

  constructor(fileVersion: number, supportedVersion: number = SESSION_FORMAT_VERSION) {
    super(
      `Unsupported session format version ${fileVersion} (max supported: ${supportedVersion})`,
    );
    this.name = "UnsupportedSessionVersionError";
    this.fileVersion = fileVersion;
    this.supportedVersion = supportedVersion;
  }
}

export function migrateV0ToV1(events: Event[]): Event[] {
  return events.map((e) => {
    let next: Event = e;
    if (next.type === "plan" && Array.isArray(next.steps)) {
      const hasLegacyStatus = next.steps.some(
        (s) => s.status !== "pending" && s.status !== "in_progress" && s.status !== "completed",
      );
      if (hasLegacyStatus) {
        next = {
          ...next,
          steps: next.steps.map((s) => ({
            ...s,
            status:
              s.status === "pending" || s.status === "in_progress" || s.status === "completed"
                ? s.status
                : "pending",
          })),
        };
      }
    }
    if (next.schemaVersion === undefined) {
      next = { ...next, schemaVersion: 1 };
    }
    return next;
  });
}

const SESSION_MIGRATIONS: readonly SessionMigrationStep[] = [
  { from: 0, to: 1, migrate: migrateV0ToV1 },
];

interface SessionMigrationResult {
  events: Event[];
  migrated: boolean;
  fromVersion: number;
  toVersion: number;
}

export function migrateSessionEvents(
  events: Event[],
  fromVersion: number,
  targetVersion: number = SESSION_FORMAT_VERSION,
  steps: readonly SessionMigrationStep[] = SESSION_MIGRATIONS,
): SessionMigrationResult {
  if (!Number.isInteger(fromVersion) || fromVersion < 0) {
    throw new UnsupportedSessionVersionError(fromVersion, targetVersion);
  }
  if (fromVersion > targetVersion) {
    throw new UnsupportedSessionVersionError(fromVersion, targetVersion);
  }
  if (fromVersion === targetVersion) {
    return { events, migrated: false, fromVersion, toVersion: targetVersion };
  }

  let current = events;
  let version = fromVersion;
  while (version < targetVersion) {
    const step = steps.find((s) => s.from === version && s.to > version && s.to <= targetVersion);
    if (!step) {
      throw new Error(`Missing session format migration from v${version} to v${targetVersion}`);
    }
    current = step.migrate(current);
    version = step.to;
  }
  return { events: current, migrated: true, fromVersion, toVersion: version };
}

/** Validate that the migration registry forms a single contiguous, strictly
 * upward chain covering every version from 0 to `targetVersion`. A gap or a
 * fork means some on-disk file can never migrate — that must fail at boot /
 * test time, not when a user's session restore hits the missing link. */
export function validateMigrationChain(
  steps: readonly SessionMigrationStep[] = SESSION_MIGRATIONS,
  targetVersion: number = SESSION_FORMAT_VERSION,
): string[] {
  const problems: string[] = [];
  const seen = new Map<number, number>();
  for (const step of steps) {
    if (!Number.isInteger(step.from) || !Number.isInteger(step.to) || step.to <= step.from) {
      problems.push(`migration step v${step.from}→v${step.to} is not strictly upward`);
      continue;
    }
    const prev = seen.get(step.from);
    if (prev !== undefined) {
      problems.push(`two migrations share the same source v${step.from} (v${prev} and v${step.to}) — the chain is forked`);
    }
    seen.set(step.from, step.to);
  }
  for (let v = 0; v < targetVersion; v++) {
    if (!seen.has(v)) {
      problems.push(`no migration leaves v${v} — files at that version can never reach v${targetVersion}`);
    }
  }
  for (const [from, to] of seen) {
    if (to > targetVersion) {
      problems.push(`migration v${from}→v${to} overshoots the current format version v${targetVersion}`);
    }
  }
  return problems;
}

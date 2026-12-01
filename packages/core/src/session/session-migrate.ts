import type { Event } from "../types.js";

export const SESSION_FORMAT_VERSION = 1;

export interface SessionMigrationStep {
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

export const SESSION_MIGRATIONS: readonly SessionMigrationStep[] = [
  { from: 0, to: 1, migrate: migrateV0ToV1 },
];

export interface SessionMigrationResult {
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

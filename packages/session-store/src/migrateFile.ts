// Durable session-format rewrite: write a new file, validate it, then switch.
// The original stays beside the live path so an interrupted migrate is re-entrant.

import { copyFile, readFile, rename, unlink } from "node:fs/promises";
import type { Event } from "@codepilot/contracts/events.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { atomicWriteFile } from "@codepilot/platform/atomicWrite.js";
import { invalidateSessionIndex } from "./derivedIndex.js";
import { parseSessionLines } from "./forkMerge.js";
import { formatSessionHeaderLine } from "./format.js";
import { migrateSessionEvents, SESSION_FORMAT_VERSION } from "./migrate.js";

function serializeSessionFile(events: Event[], forkedFrom?: ForkOrigin): string {
  const lines = [formatSessionHeaderLine(forkedFrom), ...events.map((e) => JSON.stringify(e))];
  return `${lines.join("\n")}\n`;
}

/** Rewrite `path` to the current format. The pre-migrate file is kept as
 * `${path}.v${fromVersion}`. Re-running after a crash either finds the
 * already-migrated live file or repeats the write from the retained original. */
export async function persistMigratedSessionFile(path: string, fromVersion: number, events: Event[], forkedFrom?: ForkOrigin): Promise<void> {
  if (fromVersion >= SESSION_FORMAT_VERSION) return;
  const retained = `${path}.v${fromVersion}`;
  const migrating = `${path}.migrating`;
  const body = serializeSessionFile(events, forkedFrom);
  await atomicWriteFile(migrating, body);
  const written = parseSessionLines(await readFile(migrating, "utf-8"));
  if (written.formatVersion !== SESSION_FORMAT_VERSION) {
    await unlink(migrating).catch(() => undefined);
    throw new Error(`migrated session at ${migrating} is not format ${SESSION_FORMAT_VERSION}`);
  }
  const roundTrip = migrateSessionEvents(written.events, written.formatVersion, SESSION_FORMAT_VERSION);
  if (roundTrip.events.length !== events.length) {
    await unlink(migrating).catch(() => undefined);
    throw new Error(`migrated session at ${migrating} failed event-count validation`);
  }
  try {
    await copyFile(path, retained);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await rename(migrating, path);
  invalidateSessionIndex();
}

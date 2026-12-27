/**
 * One writer for files that hold credentials, tokens, or other owner-only
 * material. Mode 0600 is applied on create and again after rename: some
 * platforms keep the destination's previous mode across replace.
 */

import { chmod, mkdir } from "node:fs/promises";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicWriteFile } from "./atomicWrite.js";

async function harden(path: string): Promise<void> {
  try {
    await chmod(path, 0o600);
  } catch {
    /* posix bits are advisory on some filesystems */
  }
}

function hardenSync(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch {
    /* posix bits are advisory on some filesystems */
  }
}

export async function writeSensitiveFile(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWriteFile(path, data);
  await harden(path);
}

export function writeSensitiveFileSync(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.sens.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  hardenSync(tmp);
  try {
    renameSync(tmp, path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EEXIST" || code === "EACCES")) {
      try {
        unlinkSync(path);
      } catch {
        /* destination may already be gone */
      }
      try {
        renameSync(tmp, path);
      } catch (err2) {
        try {
          unlinkSync(tmp);
        } catch {
          /* best-effort cleanup */
        }
        throw err2;
      }
    } else {
      try {
        unlinkSync(tmp);
      } catch {
        /* best-effort cleanup */
      }
      throw err;
    }
  }
  hardenSync(path);
}

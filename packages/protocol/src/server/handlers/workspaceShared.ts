/**
 * Shared micro-helpers for workspace handlers. Split from handlers/workspace.ts.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type ServerContext } from "../context.js";
import { resolve } from "node:path";
import type { Session } from "@codepilot/core";


export const execFileAsync = promisify(execFile);

/** First live session whose cwd matches (for MCP resource listing). Falls back
 * to any live session, or null. */
export function liveSessionForCwd(ctx: ServerContext, cwd: string): Session | null {
  const want = resolve(cwd);
  let any: Session | null = null;
  for (const s of ctx.sessions.values()) {
    any = s;
    try {
      if (resolve(s.getCwd?.() ?? ctx.defaultCwd) === want) return s;
    } catch {
      /* ignore */
    }
  }
  return any;
}

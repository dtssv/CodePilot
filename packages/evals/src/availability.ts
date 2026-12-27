/** Which tasks this machine can run. */
import { resolveBrowserExecutable } from "@codepilot/browser/backendPlaywright.js";
import type { EvalTask } from "./plan.js";

const PROBE_TIMEOUT_MS = 10_000;

/** Why the task cannot run here, or null when it can. */
export async function unavailableReason(task: EvalTask): Promise<string | null> {
  if (task.needs === undefined) return null;
  if (task.needs === "browser") {
    return resolveBrowserExecutable({ env: process.env }) ? null : "no Chromium-based browser found";
  }
  const { reachable } = task.needs;
  try {
    const res = await fetch(reachable, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.ok ? null : `${reachable} answered ${res.status}`;
  } catch {
    return `${reachable} is unreachable`;
  }
}

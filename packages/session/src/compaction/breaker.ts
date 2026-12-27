// Auto-compaction failure accounting and circuit breaker.

import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
import { DEFAULT_AUTOCOMPACT_MAX_FAILURES } from "../sessionHelpers.js";
import type { CompactionEconomyHost } from "./types.js";

export function recordCompactionFailure(host: CompactionEconomyHost, trigger: number, reason: string, force: boolean): void {
  host.compactionState.bumpFailStreak();
  const limit = host.config.autoCompactMaxConsecutiveFailures ?? DEFAULT_AUTOCOMPACT_MAX_FAILURES;
  if (!force && host.compactionState.failStreak() >= limit) {
    tripAutoCompactBreaker(host, `compaction failing (${reason})`, {
      streak: host.compactionState.failStreak(),
      before: trigger,
      after: trigger,
    });
  }
}

/** Disable auto-compaction for the rest of the session and surface why. A
 * manual `/compact` can still run and re-enable auto if it gets back under
 * budget. */
export function tripAutoCompactBreaker(host: CompactionEconomyHost, reason: string, detail: { streak: number; before: number; after: number }): void {
  if (host.compactionState.disabled()) return;
  host.compactionState.setDisabled(true);
  // Drop any staged precompute so the breaker also halts background summary.
  host.compactionState.setPrecompact(null);
  host.notify(
    withRecoveryHint({
      type: "error",
      message:
        `Auto-compaction disabled: ${reason}. Run /compact manually, trim the ` +
        `conversation, or raise the context budget. (streak ${detail.streak}, ` +
        `tokens ${detail.before}→${detail.after})`,
      recoverable: true,
    }),
  );
}

/** Produce a short title for the session. Tries the small model first,
 * then falls back to a deterministic prefix of the first user text. */

/**
 * Shared prompt fragments used by more than one surface (parent blocks,
 * sub-agent templates). Keep one source of truth so regression fixes do not
 * fork into divergent copies.
 */

/**
 * Failure classification + bounded interactive probes.
 * Used by parent `# Doing tasks` and worker `**Errors.**`.
 */
export const ERROR_CLASSIFY_BOUNDED_PROBES =
  "**On failure, classify before acting:** logic error (ran, wrong result) → diagnose, fix once; " +
  "permission/sandbox deny → never re-run with tweaked args, switch tools or request access; " +
  "transient (timeout/network) → retry **once**, read-only operations only. " +
  "Command-not-found and connect-refused are environment problems, not logic errors. " +
  "Bound long-lived probes (`ping -c N`, short timeouts); if omitted, **add bounds** — never open-ended `ping`/`tail -f`/`telnet`/`ssh`/`nc`.";

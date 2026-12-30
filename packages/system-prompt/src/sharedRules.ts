/**
 * Shared prompt fragments used by more than one surface (parent blocks,
 * sub-agent templates). Keep one source of truth so fixes do not fork into
 * divergent copies.
 */

/**
 * Failure classification + bounded interactive probes.
 * Used by parent `# Doing tasks` and worker `**Errors.**`.
 */
export const ERROR_CLASSIFY_BOUNDED_PROBES =
  "**On failure, classify first:** logic error (ran, wrong result) — diagnose and fix once; " +
  "permission/sandbox deny — never re-run with tweaked args, switch tools or request access; " +
  "transient (timeout/network) — retry **once**, read-only only. " +
  "Command-not-found and connect-refused are environment issues. " +
  "If omitted, **add bounds** to probes (`ping -c N`, short timeouts) — never open-ended `ping`/`tail -f`/`telnet`/`ssh`/`nc`.";

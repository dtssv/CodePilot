// Mutation records for the unattended crash auto-resume gate. Every refusal
// branch is a security boundary: a session resumed with nobody present
// executes writes unsupervised, so each one must be independently killable.

export default [
  {
    name: "human-mode-gate-inverted",
    file: "packages/core/src/session/autoResume.ts",
    find: "if (!UNATTENDED_SAFE_PERMISSION_MODES.includes(input.permissionMode)) {",
    replace: "if (UNATTENDED_SAFE_PERMISSION_MODES.includes(input.permissionMode)) {",
    test: "packages/core/test/autoResume.test.ts",
    expectFail: "refuses modes that can wait on a human",
  },
  {
    name: "crash-loop-guard-ignored",
    file: "packages/core/src/session/autoResume.ts",
    find: "if (input.restartLimited === true) return { ok: false, reason: \"restart-limited\" };",
    replace: "if (false) return { ok: false, reason: \"restart-limited\" };",
    test: "packages/core/test/autoResume.test.ts",
    expectFail: "refuses a crash-looping session",
  },
  {
    name: "opt-in-requirement-ignored",
    file: "packages/core/src/session/autoResume.ts",
    find: "if (input.resumeOnRestart !== true) return { ok: false, reason: \"opted-out\" };",
    replace: "if (false) return { ok: false, reason: \"opted-out\" };",
    test: "packages/core/test/autoResume.test.ts",
    expectFail: "refuses when the operator never opted in",
  },
  {
    name: "posture-scan-first-wins-instead-of-last",
    file: "packages/core/src/session/autoResume.ts",
    find: "for (let i = events.length - 1; i >= 0; i--) {",
    replace: "for (let i = 0; i < events.length; i++) {",
    test: "packages/core/test/autoResume.test.ts",
    expectFail: "the last persisted switch wins",
  },
  {
    // Session init fires the interactive auto-continue for ANY load, sweep
    // loads included; resumeInterrupted clears the recovery evidence as it
    // fires, so the unsuppressed sweep both loses the seal report and
    // re-enters turns with nobody present and no posture gate at all.
    name: "sweep-auto-continue-bypass-open",
    file: "packages/core/src/session/sessionFactory.ts",
    find: "config: { ...opts?.config, resumeInterruptedTurns: false },",
    replace: "config: { ...opts?.config },",
    test: "packages/core/test/autoResume.test.ts",
    expectFail: "never fires inside the sweep",
  },
];

// Mutation records for the plugin file watcher and its session binding. The
// invariants under attack: change detection must mean byte drift (never
// event noise), a reload must never land mid-turn, and a dead session must
// never reload.

export default [
  {
    // The fingerprint gate is what makes "watch fired" mean "trust-relevant
    // bytes drifted". Without it every mtime touch and every `.trust.json`
    // approval write triggers a reload — the dev loop degenerates into
    // reload churn, and worse: approval itself becomes a reload trigger,
    // hiding inside noise the operator cannot distinguish from real edits.
    name: "fingerprint-gate-removed",
    file: "packages/plugins/src/watch.ts",
    find: "    if (changed.length === 0) return; // spurious events — bytes identical",
    replace: "    // mutation: spurious events fire anyway",
    test: "packages/plugins/test/watch.test.ts",
    expectFail: "mtime noise is not change",
  },
  {
    // A reload swaps the tool surface, hook engine and MCP connections.
    // Landing that mid-turn corrupts the in-flight provider schema and can
    // strand tool calls — the busy wait is the only thing sequencing the
    // swap behind the turn boundary.
    name: "busy-wait-skipped",
    file: "packages/core/src/session/pluginWatchBind.ts",
    find: "        if (host.turns.isBusy()) {\n          await deps.waitUntilIdle();\n        }",
    replace: "        // mutation: reload regardless of busy state",
    test: "packages/core/test/pluginWatchBind.test.ts",
    expectFail: "a busy trigger waits for idle before reloading",
  },
  {
    // A disposed session must be inert: reloading it re-opens MCP
    // connections, re-runs hooks and rewrites config on a session whose
    // resources were already torn down — zombie work no one observes.
    // Two dispose checks guard the reload: the fire-entry one is an
    // optimization (dead sessions skip even the async dispatch), the inner
    // one after the idle wait is load-bearing — a session disposed while
    // waiting for idle must never reload. Only the inner one is
    // independently fatal, so it is the mutation target.
    name: "dispose-check-removed",
    file: "packages/core/src/session/pluginWatchBind.ts",
    find: "        if (host.disposed) return;\n        await deps.reload();",
    replace: "        await deps.reload();",
    test: "packages/core/test/pluginWatchBind.test.ts",
    expectFail: "disposal stops reloads even when events still arrive",
  },
];

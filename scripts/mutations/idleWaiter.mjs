// Mutation records for the waitUntilIdle deadlock fix: the poll fallback is
// the only thing standing between a correct-looking state machine and a
// waiter that sleeps forever.

export default [
  {
    name: "wait-until-idle-loses-poll-fallback",
    file: "packages/core/src/session/session-cancel.ts",
    find: "const poll = setInterval(check, 25);",
    replace: "const poll = setInterval(() => undefined, 60000);",
    test: "packages/core/test/queueDrainIdle.test.ts",
    expectFail: "to be 'idle'",
  },
];

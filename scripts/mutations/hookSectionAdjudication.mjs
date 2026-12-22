// Mutation records for the SystemPromptSection adjudication chain. The
// security-load-bearing mechanism: deletion finality across tier boundaries
// (a higher-tier deletion must survive lower-tier resurrection attempts).

export default [
  {
    name: "deletion-floor-removed",
    file: "packages/hooks/src/hookAdjudication.ts",
    find: "if (deletionFloor && tier !== lastTier) {",
    replace: "if (false && deletionFloor && tier !== lastTier) {",
    test: "packages/hooks/test/hookSectionAdjudication.test.ts",
    expectFail: "managed deletion is final",
  },
];

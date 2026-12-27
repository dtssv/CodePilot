// Mutation records for the review-evidence snapshot, the confidence floor,
// and the reviewer's position in the adjudication chain. Each one attacks a
// safety-bearing invariant: evidence the verdict is based on, the honesty of
// the decision itself, or the monotonicity that keeps hooks from bypassing
// the reviewer.

export default [
  {
    // Pair completeness is the evidence-interpretability invariant: a result
    // whose call is missing is output without the action that produced it.
    // Dropping the merge step splits every pair into two unrelated lines.
    name: "pair-merge-removed",
    file: "packages/permissions/src/reviewEvidence.ts",
    find: "      if (waitingIdx !== undefined) {",
    replace: "      if (false) {",
    test: "packages/permissions/test/reviewEvidence.test.ts",
    expectFail: "serializes messages and complete tool pairs oldest-first",
  },
  {
    // Tail priority under budget pressure: the newest evidence is the most
    // decision-relevant. Inverting the drop order ships stale context and
    // amputates the action being adjudicated.
    name: "budget-truncation-drops-newest",
    file: "packages/permissions/src/reviewEvidence.ts",
    find: "  for (const unit of newestFirst) {",
    replace: "  for (const unit of [...newestFirst].reverse()) {",
    test: "packages/permissions/test/reviewEvidence.test.ts",
    expectFail: "drops the oldest units first when the token budget bites",
  },
  {
    // The confidence floor is what makes the verdict honest: without it a
    // self-reported guess executes with the full force of an allow.
    name: "confidence-floor-removed",
    file: "packages/permissions/src/permissionClassifier.ts",
    find: "  const demote = confidence !== undefined && confidence < CLASSIFIER_CONFIDENCE_FLOOR;",
    replace: "  const demote = false;",
    test: "packages/kernel/test/permissionClassifier.test.ts",
    expectFail: "a low-confidence allow is no decision at all",
  },
  {
    // The reviewer's chain position is the monotonicity invariant: a hook
    // allow that settles without the reviewer is a configured bypass of every
    // deny the reviewer would have issued.
    name: "hook-allow-bypasses-reviewer",
    file: "packages/agentloop/src/agentToolPermission.ts",
    find: "      if (reviewerPending) {",
    replace: "      if (false) {",
    test: "packages/subagent/test/reviewerChain.test.ts",
    expectFail: "a hook allow does not bypass the reviewer",
  },
  {
    // Coverage honesty: an uncertain episode the human finally decided must
    // still be on the record, or the audit can only see verdicts that decided
    // outcomes and the reviewer's true uncertainty rate is invisible.
    name: "uncertain-episodes-not-audited",
    file: "packages/agentloop/src/agentToolPermission.ts",
    find: "    state.classifierAudit = {",
    replace: "    state.classifierAudit = undefined && {",
    test: "packages/subagent/test/reviewerChain.test.ts",
    expectFail: "the audit event records the review episode even when the human decided",
  },
];

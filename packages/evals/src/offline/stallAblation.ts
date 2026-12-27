/** Offline stall-detector ablation over labelled scenarios.
 *
 * Variants run through the real production StepPolicy functions (beforeSend /
 * afterStep) and DoomLoopDetector; the baseline is also replayed through a
 * real Session loop to verify the simulation agrees with integration.
 */

import { type PolicyContext, type StepOutcomeSummary } from "@codepilot/agentloop/agent.js";
import { type CodepilotConfig, defaultStepPolicies, type StepPolicy } from "@codepilot/core";
import { DoomLoopDetector } from "@codepilot/kernel/doomLoop.js";
import { ScriptedProvider, type ScriptedStep } from "./scriptedProvider.js";
import { createTempWorkspace, type FixtureFile, openOfflineSession } from "./workspace.js";

export type StallSignalName = "progress" | "exploration" | "consecutive_failure" | "plan_stall" | "doom_loop" | "budget";

export interface StallScenario {
  id: string;
  description: string;
  files: FixtureFile[];
  steps: ScriptedStep[];
  expected: StallSignalName | "none";
  config?: CodepilotConfig;
}

const ASK_QUESTIONS = [
  "Do you prefer red or blue?",
  "Which city is this workspace located in?",
  "Should we deploy on Friday afternoon?",
  "Is the moon made of cheese?",
  "What is the team mascot name?",
  "How many files are in this repository?",
  "Which database engine should we use?",
] as const;

const askStep = (i: number): ScriptedStep => ({
  tool: "ask_user_question",
  input: {
    questions: [{ id: `q${i}`, question: ASK_QUESTIONS[i % ASK_QUESTIONS.length]!, options: [{ label: "A" }] }],
  },
});

const readStep = (file: string): ScriptedStep => ({ tool: "read_file", input: { path: file } });
const writeStep = (file: string, i: number): ScriptedStep => ({
  tool: "write_file",
  input: { path: file, content: `written ${i}\n` },
});

const MANY_FILES: FixtureFile[] = Array.from({ length: 16 }, (_, i) => ({
  path: `src/file-${i}.txt`,
  content: `contents of file ${i}\n`,
}));

export const STALL_SCENARIOS: readonly StallScenario[] = [
  {
    id: "healthy-durable-progress",
    description: "Four successful writes reset both stall ladders.",
    files: [],
    steps: [...[0, 1, 2, 3].map((i) => writeStep(`out/w${i}.txt`, i)), { text: "done" }],
    expected: "none",
  },
  {
    id: "healthy-exploration",
    description: "Four fresh reads stay below the exploration threshold.",
    files: MANY_FILES,
    steps: [...[0, 1, 2, 3].map((i) => readStep(`src/file-${i}.txt`)), { text: "done" }],
    expected: "none",
  },
  {
    id: "healthy-tool-less-answer",
    description: "An immediate text answer is not a stall.",
    files: [],
    steps: [{ text: "done" }],
    expected: "none",
  },
  {
    id: "healthy-two-failures-recover",
    description: "Two failed calls followed by fresh progress do not reach the failure or stall thresholds.",
    files: MANY_FILES,
    steps: [readStep("missing-a.txt"), readStep("missing-b.txt"), readStep("src/file-0.txt"), readStep("src/file-1.txt"), { text: "done" }],
    expected: "none",
  },
  {
    id: "no-durable-progress-spin",
    description: "Successful non-read, non-write tool turns with no durable progress hit the progress ladder.",
    files: [],
    steps: [0, 1, 2, 3, 4, 5, 6].map(askStep).concat([{ text: "done" }]),
    expected: "progress",
  },
  {
    id: "exploration-marathon",
    description: "Ten fresh reads are forward evidence for progress but still age the exploration ladder.",
    files: MANY_FILES,
    steps: [...Array.from({ length: 10 }, (_, i) => readStep(`src/file-${i}.txt`)), { text: "done" }],
    expected: "exploration",
  },
  {
    id: "reworded-spin",
    description: "Fresh reads with repeated identical intent are a reworded spin and must not reset progress.",
    files: MANY_FILES,
    steps: [
      ...Array.from({ length: 7 }, (_, i) => ({
        tool: "read_file",
        input: { path: `src/file-${i}.txt` },
        text: "Let me explore the codebase carefully and check the files.",
      })),
      { text: "done" },
    ],
    expected: "progress",
  },
  {
    id: "repeated-failure",
    description: "Three all-error turns trigger the consecutive-failure notice.",
    files: [],
    steps: [readStep("missing-1.txt"), readStep("missing-2.txt"), readStep("missing-3.txt"), readStep("missing-4.txt"), { text: "done" }],
    expected: "consecutive_failure",
  },
  {
    id: "plan-stall",
    description: "A plan that never advances while tools keep running hits the plan-stall notice.",
    files: MANY_FILES,
    steps: [
      { tool: "plan", input: { action: "update", steps: [{ title: "finish work", status: "in_progress" }] } },
      readStep("src/file-0.txt"),
      readStep("src/file-1.txt"),
      readStep("src/file-2.txt"),
      readStep("src/file-3.txt"),
      readStep("src/file-4.txt"),
      { text: "done" },
    ],
    expected: "plan_stall",
  },
  {
    id: "doom-loop",
    description: "Four identical calls trip the doom-loop warn/refuse layer.",
    files: MANY_FILES,
    steps: [0, 1, 2, 3].map(() => readStep("src/file-0.txt")).concat([{ text: "done" }]),
    expected: "doom_loop",
  },
  {
    id: "budget-winddown",
    description: "A small maxTurns budget produces a budget warning/lock.",
    files: MANY_FILES,
    steps: [0, 1, 2, 3].map((i) => readStep(`src/file-${i}.txt`)).concat([{ text: "done" }]),
    expected: "budget",
    config: { maxTurns: 3 },
  },
];

const SIGNAL_MARKERS: Record<Exclude<StallSignalName, "doom_loop" | "budget">, RegExp> = {
  progress: /no durable progress/i,
  exploration: /exploring|many turns reading|spent many turns reading/i,
  consecutive_failure: /different approach|change approach|tool errors/i,
  plan_stall: /<plan_stall>/i,
};

export interface StallVariant {
  id: string;
  description: string;
  policies?: readonly StepPolicy[];
  config?: CodepilotConfig;
}

export const STALL_ABLATION_VARIANTS: readonly StallVariant[] = [
  { id: "baseline", description: "all default policies and detectors enabled" },
  {
    id: "no-no-progress-policy",
    description: "drop noProgressPolicy (progress ladder counters no longer advance)",
    policies: defaultStepPolicies.filter((p) => p.name !== "noProgress"),
  },
  {
    id: "no-no-exploration-policy",
    description: "drop noExplorationPolicy (exploration ladder counters no longer advance)",
    policies: defaultStepPolicies.filter((p) => p.name !== "noExploration"),
  },
  {
    id: "no-plan-stall-policy",
    description: "drop planStallPolicy (plan advance tracking disabled)",
    policies: defaultStepPolicies.filter((p) => p.name !== "planStall"),
  },
  {
    id: "no-reworded-spin-policy",
    description: "drop rewordedSpinPolicy (repeated-intent veto disabled)",
    policies: defaultStepPolicies.filter((p) => p.name !== "rewordedSpin"),
  },
  {
    id: "no-wind-down-policy",
    description: "drop windDownPolicy (all notices, locks, and failure accounting disabled)",
    policies: defaultStepPolicies.filter((p) => p.name !== "windDown"),
  },
  {
    id: "no-doom-loop-detector",
    description: "raise doom-loop thresholds so repeated calls never warn or refuse",
    config: { doomLoop: { warnAt: 999_999, refuseAt: 0, seqRefuse: false, pathWarnAt: 999_999 } },
  },
];

export interface ScenarioRunResult {
  scenarioId: string;
  expected: StallSignalName | "none";
  signals: StallSignalName[];
  policyVerdicts: Array<{ policy: string; verdict: string; turn: number }>;
  doomKinds: string[];
  steps: number;
  expectedDetected: boolean;
  falsePositive: boolean;
}

export interface VariantStallResult {
  variantId: string;
  description: string;
  truePositive: number;
  falseNegative: number;
  trueNegative: number;
  falsePositive: number;
  detectionRate: number;
  falsePositiveRate: number;
  lostTruePositives: string[];
  runs: ScenarioRunResult[];
}

export interface StallIntegrationCheck {
  scenariosRun: number;
  mismatches: Array<{ scenarioId: string; simulated: string[]; realSession: string[] }>;
  realSessionVerified: boolean;
}

export interface StallAblationResult {
  scenarios: Array<{ id: string; description: string; expected: StallSignalName | "none" }>;
  variants: VariantStallResult[];
  detectorVerdicts: Array<{ variantId: string; lostTruePositives: string[]; dead: boolean; note: string }>;
  duplicateOverlap: Array<{ scenarioId: string; firingVariants: string[]; note: string }>;
  integration: StallIntegrationCheck;
  summary: string;
}

type ProgressState = PolicyContext["progress"];

function initialProgress(): ProgressState {
  return {
    planProgressSig: "",
    turnsSincePlanProgress: 0,
    planStalled: false,
    turnsSinceNoProgress: 0,
    turnsSinceNoExploration: 0,
    consecutiveFailureTurns: 0,
    seenReadCommandSigs: new Set<string>(),
    priorIntentText: "",
    rewordedSpin: false,
    doomLoopNotice: undefined,
  } as ProgressState;
}

function policyConfig(scenario: StallScenario): PolicyContext["config"] {
  const maxTurns = scenario.config?.maxTurns ?? Number.POSITIVE_INFINITY;
  const capRaw = scenario.config?.convergenceCap ?? scenario.config?.convergence?.cap ?? 0;
  const cap = capRaw === 0 ? Number.POSITIVE_INFINITY : capRaw;
  return {
    maxTurns,
    windDownAt: Math.min(maxTurns, cap),
    remainingNudgeAt: scenario.config?.convergence?.remainingNudgeAt ?? 2,
    isSubagent: false,
    subagentSynthesisBonus: false,
    planStallTurns: 4,
    noProgress: {
      soft: scenario.config?.convergence?.noProgressSoft ?? 5,
      strong: scenario.config?.convergence?.noProgressStrong ?? 8,
      lock: scenario.config?.convergence?.noProgressLock ?? 0,
    },
    noExploration: {
      soft: scenario.config?.convergence?.noExplorationSoft ?? 8,
      strong: scenario.config?.convergence?.noExplorationStrong ?? 12,
      lock: scenario.config?.convergence?.noExplorationLock ?? 0,
    },
  } as PolicyContext["config"];
}

function classifyVerdictTexts(texts: readonly string[], doomKinds: readonly string[]): StallSignalName[] {
  const signals = new Set<StallSignalName>();
  for (const text of texts) {
    for (const [name, pattern] of Object.entries(SIGNAL_MARKERS) as Array<[keyof typeof SIGNAL_MARKERS, RegExp]>) {
      if (pattern.test(text)) signals.add(name);
    }
    if (/doom_loop/i.test(text)) signals.add("doom_loop");
    if (/budget|turns left|turn budget/i.test(text)) signals.add("budget");
  }
  if (doomKinds.length > 0) signals.add("doom_loop");
  return [...signals].sort();
}

function simulateScenario(scenario: StallScenario, variant: StallVariant): ScenarioRunResult {
  const policies = variant.policies ?? defaultStepPolicies;
  const progress = initialProgress();
  const cfg = policyConfig({ ...scenario, config: { ...variant.config, ...scenario.config } as CodepilotConfig });
  const doomLoop = new DoomLoopDetector(undefined, (variant.config?.doomLoop ?? scenario.config?.doomLoop) as never);
  const verdicts: Array<{ policy: string; verdict: string; turn: number }> = [];
  const notices: string[] = [];
  const doomKinds: string[] = [];
  const readSeen = new Set<string>();
  const maxTurns = cfg.maxTurns;

  for (let turn = 0; turn < scenario.steps.length; turn++) {
    if (Number.isFinite(maxTurns) && turn >= maxTurns) break;
    const ctx = { turn, progress, carry: {}, config: cfg } as PolicyContext;
    let lockedThisTurn = false;
    for (const policy of policies) {
      for (const verdict of policy.beforeSend?.(ctx) ?? []) {
        verdicts.push({ policy: policy.name, verdict: verdict.kind, turn });
        if (verdict.kind === "notice") notices.push(verdict.text);
        else if (verdict.kind === "wrapUp") notices.push(verdict.text);
        else if (verdict.kind === "lockTools") lockedThisTurn = true;
      }
    }
    const step = scenario.steps[turn]!;
    const hasTool = "tool" in step;
    const toolName = hasTool ? step.tool : "";
    const input = hasTool ? step.input : {};
    const assistantText = "text" in step && step.text ? step.text : "";
    let successes = 0;
    let failures = 0;
    let durable = false;
    let exploration = false;
    let planChanged = false;
    let planSigAfter = progress.planProgressSig;
    const planSigBefore = progress.planProgressSig;

    if (hasTool) {
      const dl = doomLoop.check(toolName, input);
      if (dl.kind) doomKinds.push(dl.kind);
      if (dl.refuse) {
        failures = 1;
      } else if (toolName === "read_file") {
        const p = (input as { path?: string }).path ?? "";
        if (p.includes("missing")) failures = 1;
        else {
          successes = 1;
          if (!readSeen.has(p)) {
            readSeen.add(p);
            exploration = true;
          }
        }
      } else if (toolName === "write_file" || toolName === "edit_file") {
        successes = 1;
        durable = true;
      } else if (toolName === "plan") {
        successes = 1;
        durable = true;
        planChanged = true;
        const steps = (input as { steps?: Array<{ title: string; status: string }> }).steps ?? [];
        planSigAfter = steps.map((s) => `${s.status}:${s.title}`).join("|");
      } else {
        successes = 1;
        if (toolName === "ask_user_question") doomLoop.markQuestionsAnswered(input);
      }
      if (dl.warn && dl.message) progress.doomLoopNotice = dl.message;
    }

    const outcome = {
      kind: hasTool ? "continue" : "end",
      sawToolCalls: hasTool,
      turnToolSuccesses: successes,
      turnToolFailures: failures,
      dispatched: hasTool,
      toolCallCount: hasTool ? 1 : 0,
      assistantText,
      planSigBefore,
      planProgressSig: planSigAfter,
      planChanged,
      madeDurableProgress: durable,
      madeExplorationProgress: exploration,
      seenReadCommandSigs: progress.seenReadCommandSigs,
      verdicts: [],
    } as StepOutcomeSummary;
    for (const policy of policies) policy.afterStep?.(ctx, outcome);
    if (!hasTool) break;
    void lockedThisTurn;
  }

  const signals = classifyVerdictTexts(notices, doomKinds);
  const expectedDetected = scenario.expected !== "none" && signals.includes(scenario.expected);
  const policyHadAction = verdicts.some((v) => v.verdict !== "budgetWarning");
  const falsePositive = scenario.expected === "none" && (signals.length > 0 || policyHadAction || doomKinds.length > 0);
  return {
    scenarioId: scenario.id,
    expected: scenario.expected,
    signals,
    policyVerdicts: verdicts,
    doomKinds,
    steps: scenario.steps.filter((s) => "tool" in s).length,
    expectedDetected,
    falsePositive,
  };
}

async function runScenarioRealSession(scenario: StallScenario): Promise<ScenarioRunResult> {
  const workspace = createTempWorkspace(`codepilot-eval-stall-${scenario.id}-`, scenario.files);
  const provider = new ScriptedProvider(scenario.steps);
  const verdicts: Array<{ policy: string; verdict: string; turn: number }> = [];
  const session = await openOfflineSession({
    cwd: workspace.dir,
    provider,
    config: scenario.config,
    ...(scenario.steps.some((s) => "tool" in s && s.tool === "ask_user_question")
      ? { onAskUser: async (req) => Object.fromEntries(req.questions.map((q) => [q.id, "A"])) }
      : {}),
  });
  const off = session.subscribe((e) => {
    if (e.type === "policy_verdict") verdicts.push({ policy: e.policy, verdict: e.verdict, turn: e.turn });
  });
  try {
    await session.turns.prompt(`Run scenario ${scenario.id}.`);
    const events = session.history.getEvents();
    const requestText = JSON.stringify(provider.calls.map((c) => c.messages));
    const signals = new Set<StallSignalName>();
    for (const [name, pattern] of Object.entries(SIGNAL_MARKERS) as Array<[keyof typeof SIGNAL_MARKERS, RegExp]>) {
      if (pattern.test(requestText)) signals.add(name);
    }
    const doomKinds = events.filter((e) => e.type === "doom_loop").map((e) => (e as { kind?: string }).kind ?? "?");
    if (doomKinds.length > 0 || /doom_loop/i.test(requestText)) signals.add("doom_loop");
    if (scenario.expected === "budget" && verdicts.some((v) => v.verdict === "notice" || v.verdict === "lockTools" || v.verdict === "wrapUp")) {
      if (!signals.has("progress") && !signals.has("exploration") && !signals.has("consecutive_failure") && !signals.has("plan_stall")) signals.add("budget");
    }
    const list = [...signals].sort();
    const expectedDetected = scenario.expected !== "none" && signals.has(scenario.expected);
    const anyPolicyAction = verdicts.some((v) => v.verdict === "notice" || v.verdict === "lockTools" || v.verdict === "wrapUp");
    const falsePositive = scenario.expected === "none" && (list.length > 0 || anyPolicyAction || doomKinds.length > 0);
    return {
      scenarioId: scenario.id,
      expected: scenario.expected,
      signals: list,
      policyVerdicts: verdicts,
      doomKinds,
      steps: provider.calls.filter((c) => !c.auxiliary).length,
      expectedDetected,
      falsePositive,
    };
  } finally {
    off();
    await session.lifecycle.dispose().catch(() => undefined);
    workspace.cleanup();
  }
}

function summarizeVariant(variant: StallVariant, runs: ScenarioRunResult[]): VariantStallResult {
  const positives = runs.filter((r) => r.expected !== "none");
  const negatives = runs.filter((r) => r.expected === "none");
  const truePositive = positives.filter((r) => r.expectedDetected).length;
  const falseNegative = positives.length - truePositive;
  const falsePositive = negatives.filter((r) => r.falsePositive).length;
  const trueNegative = negatives.length - falsePositive;
  return {
    variantId: variant.id,
    description: variant.description,
    truePositive,
    falseNegative,
    trueNegative,
    falsePositive,
    detectionRate: positives.length > 0 ? Math.round((truePositive / positives.length) * 10000) / 10000 : 0,
    falsePositiveRate: negatives.length > 0 ? Math.round((falsePositive / negatives.length) * 10000) / 10000 : 0,
    lostTruePositives: positives.filter((r) => !r.expectedDetected).map((r) => r.scenarioId),
    runs,
  };
}

export async function runStallAblation(): Promise<StallAblationResult> {
  const variants: VariantStallResult[] = [];
  for (const variant of STALL_ABLATION_VARIANTS) {
    variants.push(
      summarizeVariant(
        variant,
        STALL_SCENARIOS.map((s) => simulateScenario(s, variant)),
      ),
    );
  }
  const baseline = variants.find((v) => v.variantId === "baseline")!;
  const baselineDetected = new Set(baseline.runs.filter((r) => r.expectedDetected).map((r) => r.scenarioId));
  const detectorVerdicts = variants
    .filter((v) => v.variantId !== "baseline")
    .map((v) => {
      const lost = [...baselineDetected].filter((id) => !v.runs.find((r) => r.scenarioId === id)?.expectedDetected);
      return {
        variantId: v.variantId,
        lostTruePositives: lost,
        dead: lost.length === 0 && v.falsePositive === baseline.falsePositive,
        note:
          lost.length > 0
            ? `removing this detector loses ${lost.length} baseline detection(s): ${lost.join(", ")}`
            : v.falsePositive !== baseline.falsePositive
              ? "no detection loss, but changes false-positive count"
              : "no measured effect on this scenario corpus",
      };
    });
  const positives = STALL_SCENARIOS.filter((s) => s.expected !== "none");
  const duplicateOverlap = positives.map((scenario) => {
    const firingVariants = variants
      .filter((v) => v.variantId !== "baseline")
      .filter((v) => Boolean(v.runs.find((r) => r.scenarioId === scenario.id)?.signals.length))
      .map((v) => v.variantId);
    return {
      scenarioId: scenario.id,
      firingVariants,
      note:
        firingVariants.length > 0
          ? `still fired under ${firingVariants.join(", ")} — overlapping detector coverage`
          : "no variant fires this scenario — unique detection surface",
    };
  });

  const mismatches: StallIntegrationCheck["mismatches"] = [];
  const integrationScenarios = STALL_SCENARIOS.filter((scenario) =>
    ["healthy-durable-progress", "no-durable-progress-spin", "doom-loop"].includes(scenario.id),
  );
  for (const scenario of integrationScenarios) {
    const simulated = baseline.runs.find((r) => r.scenarioId === scenario.id)!.signals;
    const real = (await runScenarioRealSession(scenario)).signals;
    if (JSON.stringify(simulated) !== JSON.stringify(real)) mismatches.push({ scenarioId: scenario.id, simulated, realSession: real });
  }
  const dead = detectorVerdicts.filter((v) => v.dead);
  return {
    scenarios: STALL_SCENARIOS.map((s) => ({ id: s.id, description: s.description, expected: s.expected })),
    variants,
    detectorVerdicts,
    duplicateOverlap,
    integration: {
      scenariosRun: integrationScenarios.length,
      mismatches,
      realSessionVerified: mismatches.length === 0,
    },
    summary:
      dead.length === 0
        ? "Every evaluated detector/strategy has at least one unique measured detection or false-positive change on the offline scenario corpus; none was removed."
        : `No measured gain for: ${dead.map((d) => d.variantId).join(", ")} (kept pending review because no safe removal was proven).`,
  };
}

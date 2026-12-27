/** Offline skill path-trigger accuracy eval over a real Session read/write/edit loop. */
import path from "node:path";
import { type Event, setProjectTrust } from "@codepilot/core";
import { clearPathTriggeredSkills } from "@codepilot/session/skillPathTrigger.js";
import { skillMatchesRelPath } from "@codepilot/skills/skillPaths.js";
import { type ClassificationMetrics, classificationMetrics, roundMetric } from "./metrics.js";
import { ScriptedProvider, type ScriptedStep } from "./scriptedProvider.js";
import { createTempWorkspace, openOfflineSession } from "./workspace.js";

export interface SkillFixture {
  name: string;
  paths: string[];
  body: string;
}

export interface SkillPathCase {
  path: string;
  operation: "read" | "edit" | "write";
  expectedSkills: string[];
}

export const SKILL_PATH_SKILLS: readonly SkillFixture[] = [
  { name: "ts-only", paths: ["src/**/*.ts", "packages/*/src/**/*.ts"], body: "SKILL_BODY_TS" },
  { name: "tests-ts", paths: ["**/*.test.ts", "test/**/*.ts"], body: "SKILL_BODY_TEST" },
  { name: "python-scripts", paths: ["scripts/**/*.py", "*.py"], body: "SKILL_BODY_PY" },
  { name: "docs-md", paths: ["docs/**/*.md", "README.md"], body: "SKILL_BODY_DOCS" },
  { name: "config-files", paths: ["**/*.json", "*.yaml"], body: "SKILL_BODY_CONFIG" },
];

export const SKILL_PATH_CORPUS: readonly SkillPathCase[] = [
  { path: "src/app.ts", operation: "read", expectedSkills: ["ts-only"] },
  { path: "src/nested/deep/util.ts", operation: "read", expectedSkills: ["ts-only"] },
  { path: "packages/foo/src/index.ts", operation: "read", expectedSkills: ["ts-only"] },
  { path: "test/app.test.ts", operation: "read", expectedSkills: ["tests-ts"] },
  { path: "test/helpers.ts", operation: "read", expectedSkills: ["tests-ts"] },
  { path: "docs/guide.md", operation: "read", expectedSkills: ["docs-md"] },
  { path: "README.md", operation: "read", expectedSkills: ["docs-md"] },
  { path: "scripts/release.py", operation: "read", expectedSkills: ["python-scripts"] },
  { path: "setup.py", operation: "read", expectedSkills: ["python-scripts"] },
  { path: "config/app.json", operation: "read", expectedSkills: ["config-files"] },
  { path: "deploy.yaml", operation: "read", expectedSkills: ["config-files"] },
  { path: "src/widget.tsx", operation: "read", expectedSkills: [] },
  { path: "src/app.js", operation: "read", expectedSkills: [] },
  { path: "docs/guide.txt", operation: "read", expectedSkills: [] },
  { path: "test/notes.txt", operation: "read", expectedSkills: [] },
  { path: "vendor/app.py", operation: "read", expectedSkills: [] },
  { path: "packages/foo/src/index.tsx", operation: "read", expectedSkills: [] },
  { path: ".hidden/src/app.ts", operation: "read", expectedSkills: [] },
  { path: "src/edited.ts", operation: "edit", expectedSkills: ["ts-only"] },
  { path: "src/generated.ts", operation: "write", expectedSkills: ["ts-only"] },
];

const FIXTURE_FILES = [
  "src/app.ts",
  "src/nested/deep/util.ts",
  "packages/foo/src/index.ts",
  "test/app.test.ts",
  "test/helpers.ts",
  "docs/guide.md",
  "README.md",
  "scripts/release.py",
  "setup.py",
  "config/app.json",
  "deploy.yaml",
  "src/widget.tsx",
  "src/app.js",
  "docs/guide.txt",
  "test/notes.txt",
  "vendor/app.py",
  "packages/foo/src/index.tsx",
  ".hidden/src/app.ts",
  "src/edited.ts",
] as const;

export interface SkillPathCaseResult {
  path: string;
  operation: SkillPathCase["operation"];
  expected: string[];
  triggered: string[];
  missing: string[];
  unexpected: string[];
}

export interface SkillPathEvalResult {
  corpusSize: number;
  pairMetrics: ClassificationMetrics;
  pathExactMatches: number;
  pathAccuracy: number;
  falsePositives: Array<{ path: string; unexpected: string[] }>;
  falseNegatives: Array<{ path: string; missing: string[] }>;
  duplicateSuppression: { newInjectionOnRepeat: boolean; cachedToolResultRepeatsNotice: boolean };
  cases: SkillPathCaseResult[];
  ruleMatcherMetrics: ClassificationMetrics;
}

function skillNamesFromText(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/^# skill:\s*([^\s]+)/gm)) names.add(match[1]!);
  return [...names];
}

function relevantEventText(event: Event): string {
  // The durable context_injection section is cumulative (it carries every
  // path-triggered skill so far). The tool result receives only the fresh
  // notice for the path just touched, which is the per-operation signal.
  if (event.type === "tool_result") return event.content;
  return "";
}

function toolStepFor(item: SkillPathCase): ScriptedStep {
  if (item.operation === "write") {
    return { tool: "write_file", input: { path: item.path, content: "export const generated = true;\n" } };
  }
  if (item.operation === "edit") {
    return { tool: "edit_file", input: { path: item.path, search: "old", replace: "new" } };
  }
  return { tool: "read_file", input: { path: item.path } };
}

export async function runSkillPathEval(): Promise<SkillPathEvalResult> {
  const fixtures = [
    ...FIXTURE_FILES.map((file) => ({
      path: file,
      content: file === "src/edited.ts" ? "export const value = 'old';\n" : "export const value = 1;\n",
    })),
    ...SKILL_PATH_SKILLS.map((skill) => ({
      path: path.join(".codepilot", "skills", skill.name, "SKILL.md"),
      content: `---\nname: ${skill.name}\ndescription: ${skill.name} fixture\npaths:\n${skill.paths.map((p) => `  - ${p}`).join("\n")}\n---\n${skill.body}\n`,
    })),
  ];
  const workspace = createTempWorkspace("codepilot-eval-skill-path-", fixtures);
  setProjectTrust(workspace.dir, true);
  const cases: SkillPathCaseResult[] = [];
  const labels: Array<{ expected: boolean; predicted: boolean }> = [];
  const corpusSteps: ScriptedStep[] = SKILL_PATH_CORPUS.flatMap((item) => [toolStepFor(item), { text: `Checked ${item.path}.` }]);
  const provider = new ScriptedProvider(corpusSteps);
  const session = await openOfflineSession({ cwd: workspace.dir, provider });
  try {
    for (const item of SKILL_PATH_CORPUS) {
      // Isolate each labelled path so per-skill once-per-session injection
      // state from an earlier matching path does not mask this case.
      clearPathTriggeredSkills(session.id);
      const before = session.history.getEvents().length;
      await session.turns.prompt(`Inspect ${item.path}.`);
      const fresh = session.history.getEvents().slice(before);
      const triggered = new Set<string>();
      for (const event of fresh) {
        for (const name of skillNamesFromText(relevantEventText(event))) triggered.add(name);
      }
      const triggeredList = [...triggered].sort();
      const expected = new Set(item.expectedSkills);
      for (const skill of SKILL_PATH_SKILLS) {
        labels.push({ expected: expected.has(skill.name), predicted: triggered.has(skill.name) });
      }
      const missing = [...expected].filter((name) => !triggered.has(name)).sort();
      const unexpected = triggeredList.filter((name) => !expected.has(name));
      cases.push({
        path: item.path,
        operation: item.operation,
        expected: [...expected].sort(),
        triggered: triggeredList,
        missing,
        unexpected,
      });
    }
  } finally {
    await session.lifecycle.dispose().catch(() => undefined);
  }

  const dupProvider = new ScriptedProvider([
    { tool: "read_file", input: { path: "src/app.ts" } },
    { text: "first read" },
    { tool: "read_file", input: { path: "src/app.ts" } },
    { text: "second read" },
  ]);
  const dupSession = await openOfflineSession({ cwd: workspace.dir, provider: dupProvider });
  let newInjectionOnRepeat = false;
  let cachedToolResultRepeatsNotice = false;
  try {
    await dupSession.turns.prompt("Inspect src/app.ts first.");
    const beforeSecond = dupSession.history.getEvents().length;
    await dupSession.turns.prompt("Inspect src/app.ts again.");
    const secondEvents = dupSession.history.getEvents().slice(beforeSecond);
    newInjectionOnRepeat = secondEvents.some(
      (event) => event.type === "context_injection" && event.channel === "path_triggered_skills" && skillNamesFromText(event.text).includes("ts-only"),
    );
    cachedToolResultRepeatsNotice = secondEvents.some((event) => skillNamesFromText(relevantEventText(event)).includes("ts-only"));
  } finally {
    await dupSession.lifecycle.dispose().catch(() => undefined);
    workspace.cleanup();
  }

  const ruleLabels: Array<{ expected: boolean; predicted: boolean }> = [];
  for (const item of SKILL_PATH_CORPUS) {
    for (const skill of SKILL_PATH_SKILLS) {
      ruleLabels.push({
        expected: item.expectedSkills.includes(skill.name),
        predicted: skillMatchesRelPath(skill.paths, item.path),
      });
    }
  }
  const pairMetrics = classificationMetrics(labels);
  const exact = cases.filter((c) => c.missing.length === 0 && c.unexpected.length === 0).length;
  return {
    corpusSize: cases.length,
    pairMetrics: {
      ...pairMetrics,
      precision: roundMetric(pairMetrics.precision),
      recall: roundMetric(pairMetrics.recall),
      f1: roundMetric(pairMetrics.f1),
      falsePositiveRate: roundMetric(pairMetrics.falsePositiveRate),
    },
    pathExactMatches: exact,
    pathAccuracy: roundMetric(exact / cases.length) ?? 0,
    falsePositives: cases.filter((c) => c.unexpected.length > 0).map((c) => ({ path: c.path, unexpected: c.unexpected })),
    falseNegatives: cases.filter((c) => c.missing.length > 0).map((c) => ({ path: c.path, missing: c.missing })),
    duplicateSuppression: { newInjectionOnRepeat, cachedToolResultRepeatsNotice },
    cases,
    ruleMatcherMetrics: classificationMetrics(ruleLabels),
  };
}

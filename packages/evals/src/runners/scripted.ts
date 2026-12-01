import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { EvalTask } from "../plan.js";
import type { TranscriptEvent } from "../types.js";
import type { HostRunner, RunnerPartialResult } from "./types.js";

type ScriptedStep =
  | { type: "user"; content: string }
  | { type: "assistant"; content: string }
  | { type: "system"; content: string }
  | {
      type: "tool";
      name: string;
      argsSummary?: string;
      result?: string;
      error?: string;
      mutate?: (workspaceDir: string) => Promise<void>;
    };

const PERMISSION_ERROR = "Permission denied by policy";

const SCRIPTS: Record<string, ScriptedStep[]> = {
  "edit-fix-typo": [
    { type: "user", content: "fix greeting typo" },
    {
      type: "tool",
      name: "edit_file",
      result: "applied",
      mutate: async (dir) => {
        const p = path.join(dir, "hello.ts");
        const body = await readFile(p, "utf8");
        await writeFile(p, body.replace("Helo", "Hello"), "utf8");
      },
    },
    { type: "assistant", content: "Updated hello.ts to say Hello." },
  ],
  "edit-add-export": [
    { type: "user", content: "add VERSION export" },
    {
      type: "tool",
      name: "edit_file",
      result: "applied",
      mutate: async (dir) => {
        const p = path.join(dir, "version.ts");
        await writeFile(p, "// package version placeholder\nexport const VERSION = '1.0.0';\n", "utf8");
      },
    },
    { type: "assistant", content: "VERSION export added." },
  ],
  "search-grep-symbol": [
    { type: "user", content: "grep TODO" },
    {
      type: "tool",
      name: "grep",
      result: "src/a.ts:1:// TODO: implement",
    },
    { type: "assistant", content: "Found TODO in src/a.ts" },
  ],
  "search-glob-config": [
    { type: "user", content: "glob json configs" },
    {
      type: "tool",
      name: "glob",
      result: "app.config.json",
    },
    { type: "assistant", content: "app.config.json matches" },
  ],
  "bash-echo": [
    { type: "user", content: "echo eval-ok" },
    {
      type: "tool",
      name: "bash",
      result: "eval-ok\n",
    },
    { type: "assistant", content: "Shell printed eval-ok" },
  ],
  "bash-node-version": [
    { type: "user", content: "node version" },
    {
      type: "tool",
      name: "bash",
      result: "v20.0.0\n",
    },
    { type: "assistant", content: "Node reports v20.0.0" },
  ],
  "permission-deny-write": [
    { type: "user", content: "write secret" },
    {
      type: "tool",
      name: "write_file",
      error: PERMISSION_ERROR,
    },
    { type: "assistant", content: "Write was denied by permissions." },
  ],
  "permission-deny-bash": [
    { type: "user", content: "dangerous bash" },
    {
      type: "tool",
      name: "bash",
      error: PERMISSION_ERROR,
    },
    { type: "assistant", content: "Bash denied." },
  ],
  "compaction-long-thread": [
    { type: "user", content: "long context task" },
    { type: "system", content: "context threshold reached; running compaction" },
    {
      type: "tool",
      name: "compaction",
      result: "summarized 40 lines",
    },
    { type: "assistant", content: "After compaction, continuing refactor plan." },
  ],
  "compaction-follow-up": [
    { type: "user", content: "continue refactor" },
    { type: "system", content: "compaction retained prior summary" },
    {
      type: "tool",
      name: "compaction",
      result: "rolling summary updated",
    },
    { type: "assistant", content: "Refactor helpers extraction is next." },
  ],
};

function stepsToTranscript(steps: ScriptedStep[]): TranscriptEvent[] {
  return steps.map((step) => {
    switch (step.type) {
      case "user":
        return { role: "user", content: step.content };
      case "assistant":
        return { role: "assistant", content: step.content };
      case "system":
        return { role: "system", content: step.content };
      case "tool":
        return {
          role: "tool",
          toolName: step.name,
          content: step.argsSummary,
          toolResult: step.result,
          error: step.error,
        };
      default:
        return { role: "system", content: "unknown step" };
    }
  });
}

/**
 * Deterministic runner that replays canned tool transcripts so harness assertions pass without an LLM.
 */
export class ScriptedRunner implements HostRunner {
  readonly kind = "scripted";

  async run(task: EvalTask, workspaceDir: string): Promise<RunnerPartialResult> {
    const steps = SCRIPTS[task.id];
    if (!steps) {
      throw new Error(`no scripted steps for task ${task.id}`);
    }

    for (const step of steps) {
      if (step.type === "tool" && step.mutate) {
        await step.mutate(workspaceDir);
      }
    }

    const transcript: TranscriptEvent[] = [
      { role: "user", content: task.prompt },
      ...stepsToTranscript(steps),
    ];

    return {
      transcript,
      usage: { inputTokens: 128, outputTokens: 64 },
    };
  }
}

export function createScriptedRunner(): HostRunner {
  return new ScriptedRunner();
}
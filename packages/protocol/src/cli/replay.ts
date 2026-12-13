import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  applyReplayOverrides,
  createSession,
  deriveReplayScript,
  deriveToolResultReplayFixture,
  extractFinalAssistantText,
  firstUserPrompt,
  readSessionEventsWithFork,
  ScriptedReplayProvider,
  type Event,
  type ReplaySidecar,
} from "@codepilot/core";

function parseJsonlEvents(text: string): Event[] {
  const events: Event[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as Event | { type?: string };
    if (parsed.type === "format") continue;
    events.push(parsed as Event);
  }
  return events;
}

export async function loadReplayEvents(input: string): Promise<Event[]> {
  const path = resolve(input);
  if (existsSync(path) || input.endsWith(".jsonl")) {
    return parseJsonlEvents(await readFile(path, "utf8"));
  }
  return readSessionEventsWithFork(input);
}

async function readSidecar(path: string | undefined): Promise<ReplaySidecar | undefined> {
  if (!path) return undefined;
  return JSON.parse(await readFile(resolve(path), "utf8")) as ReplaySidecar;
}

interface ReplayRunSummary {
  sessionId: string;
  scriptEntries: number;
  providerCalls: number;
  scriptExhausted: boolean;
  events: number;
  finalText: string;
}

export async function runKeylessReplay(args: {
  events: readonly Event[];
  cwd: string;
  sidecar?: ReplaySidecar;
  model?: string;
  toolMode?: "live" | "fixture";
}): Promise<ReplayRunSummary> {
  const script = applyReplayOverrides(deriveReplayScript(args.events), args.sidecar);
  const provider = new ScriptedReplayProvider(script, { model: args.model });
  const session = await createSession({
    cwd: args.cwd,
    config: { permissionMode: "yolo" },
    provider,
    pluginRuntimes: false,
    ...(args.toolMode !== "live"
      ? { toolResultReplay: deriveToolResultReplayFixture(args.events) }
      : {}),
  });
  try {
    await session.turns.prompt(firstUserPrompt(args.events));
    const events = session.history.getEvents();
    return {
      sessionId: session.id,
      scriptEntries: script.entries.length,
      providerCalls: provider.calls.length,
      scriptExhausted: provider.exhausted,
      events: events.length,
      finalText: extractFinalAssistantText(events),
    };
  } finally {
    await session.lifecycle.dispose();
  }
}

export async function cmdReplay(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const input = positional[0];
  if (!input) {
    process.stderr.write("usage: codepilot replay <session-id|file.jsonl> [--out script.json] [--execute --cwd DIR] [--tool-mode fixture|live] [--sidecar file]\n");
    return 2;
  }
  const events = await loadReplayEvents(input);
  const sidecar = await readSidecar(flags.sidecar as string | undefined);
  const script = applyReplayOverrides(deriveReplayScript(events), sidecar);

  if (flags.execute === true) {
    const cwdFlag = flags.cwd;
    if (typeof cwdFlag !== "string" || !cwdFlag) {
      process.stderr.write("codepilot replay --execute requires --cwd DIR so tool side effects stay in an explicit workspace\n");
      return 2;
    }
    const cwd = resolve(cwdFlag);
    await mkdir(cwd, { recursive: true });
    const summary = await runKeylessReplay({
      events,
      cwd,
      sidecar,
      model: typeof flags.model === "string" ? flags.model : undefined,
      toolMode: flags["tool-mode"] === "live" ? "live" : "fixture",
    });
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return 0;
  }

  const text = JSON.stringify(script, null, 2) + "\n";
  if (typeof flags.out === "string") {
    await writeFile(resolve(flags.out), text, "utf8");
  } else {
    process.stdout.write(text);
  }
  return 0;
}

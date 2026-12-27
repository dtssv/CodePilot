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
  buildProviderRequestExport,
  inspectProviderRequests,
  reconstructProviderRequestsOffline,
  anthropicCachePlacementConfigFromProviderConfig,
  snapshotProviderRequestWire,
  type Event,
  type ProviderRequestExport,
  type ProviderRequestInspection,
  type ReplaySidecar,
} from "@codepilot/core";

function parseJsonlEvents(text: string): Event[] {
  const events: Event[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as Event | { type?: string | undefined };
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

function originalRequestFingerprints(events: readonly Event[]): Array<string | undefined> {
  const fingerprints: Array<string | undefined> = [];
  for (const event of events) {
    if (event.type === "request") fingerprints.push(event.inputFingerprint);
  }
  return fingerprints;
}

function originalInputManifests(events: readonly Event[]): Array<Extract<Event, { type: "request_input" }>> {
  return events.filter((e): e is Extract<Event, { type: "request_input" }> => e.type === "request_input");
}

interface ReplayRunSummary {
  sessionId: string;
  scriptEntries: number;
  providerCalls: number;
  scriptExhausted: boolean;
  events: number;
  finalText: string;
  requestInspections?: ProviderRequestInspection[] | undefined;
  requestExport?: ProviderRequestExport | undefined;
}

export async function runKeylessReplay(args: {
  events: readonly Event[];
  cwd: string;
  sidecar?: ReplaySidecar | undefined;
  model?: string | undefined;
  toolMode?: "live" | "fixture" | undefined;
  inspectRequests?: boolean | undefined;
  includeRequestWire?: boolean | undefined;
  reconstructAnthropicCache?: boolean | undefined;
}): Promise<ReplayRunSummary> {
  const script = applyReplayOverrides(deriveReplayScript(args.events), args.sidecar);
  const provider = new ScriptedReplayProvider(script, { model: args.model });
  const session = await createSession({
    cwd: args.cwd,
    config: { permissionMode: "yolo" },
    provider,
    pluginRuntimes: false,
    ...(args.toolMode !== "live" ? { toolResultReplay: deriveToolResultReplayFixture(args.events) } : {}),
  });
  try {
    await session.turns.prompt(firstUserPrompt(args.events));
    const events = session.history.getEvents();
    const requestInspectionArgs = {
      cwd: args.cwd,
      originalFingerprints: originalRequestFingerprints(args.events),
      originalInputManifests: originalInputManifests(args.events),
      ...(args.reconstructAnthropicCache === true ? { anthropicCache: {} } : {}),
    };
    return {
      sessionId: session.id,
      scriptEntries: script.entries.length,
      providerCalls: provider.calls.length,
      scriptExhausted: provider.exhausted,
      events: events.length,
      finalText: extractFinalAssistantText(events),
      ...(args.inspectRequests === true
        ? {
            requestInspections: inspectProviderRequests(provider.calls, requestInspectionArgs),
          }
        : {}),
      ...(args.includeRequestWire === true
        ? {
            requestExport: buildProviderRequestExport(provider.calls, requestInspectionArgs),
          }
        : {}),
    };
  } finally {
    await session.lifecycle.dispose();
  }
}

interface OfflineRequestInspectionSummary {
  sessions: number;
  requests: number;
  exact: number;
  partial: number;
  unreconstructable: number;
  fingerprintMatches: number;
}

async function runOfflineRequestInspection(args: {
  events: readonly Event[];
  cwd?: string | undefined;
  artifactStoreDir?: string | undefined;
  inspectRequests?: boolean | undefined;
  includeRequestWire?: boolean | undefined;
  reconstructAnthropicCache?: boolean | undefined;
}): Promise<{
  reconstruction: Awaited<ReturnType<typeof reconstructProviderRequestsOffline>>;
  summary: OfflineRequestInspectionSummary;
  inspections?: ProviderRequestInspection[] | undefined;
  export?: unknown | undefined;
}> {
  const reconstruction = await reconstructProviderRequestsOffline(args.events, {
    ...(args.cwd ? { cwd: args.cwd } : {}),
    ...(args.artifactStoreDir ? { artifactStoreDir: args.artifactStoreDir } : {}),
  });
  const fingerprints = originalRequestFingerprints(args.events);
  const manifests = originalInputManifests(args.events);
  const inspections: ProviderRequestInspection[] = [];
  const exportRequests: unknown[] = [];
  for (const request of reconstruction.requests) {
    const inspection = request.call
      ? inspectProviderRequests([request.call], {
          ...(args.cwd ? { cwd: args.cwd } : {}),
          originalFingerprints: [fingerprints[request.callIndex]],
          originalInputManifests: manifests[request.callIndex] ? [manifests[request.callIndex]!] : [],
          ...(args.reconstructAnthropicCache === true
            ? {
                anthropicCache: anthropicCachePlacementConfigFromProviderConfig(request.providerConfig),
              }
            : {}),
        })[0]
      : undefined;
    if (inspection) {
      inspections.push({ ...inspection, callIndex: request.callIndex });
    }
    if (args.includeRequestWire === true) {
      const { call: _call, ...diagnostics } = request;
      exportRequests.push({
        ...diagnostics,
        ...(inspection?.components ? { components: inspection.components } : {}),
        ...(inspection?.anthropicCacheBreakpoints ? { anthropicCacheBreakpoints: inspection.anthropicCacheBreakpoints } : {}),
        ...(request.call ? { wire: snapshotProviderRequestWire(request.call) } : {}),
      });
    }
  }
  const summary = {
    sessions: 1,
    requests: reconstruction.requests.length,
    exact: reconstruction.requests.filter((r) => r.status === "exact").length,
    partial: reconstruction.requests.filter((r) => r.status === "partial").length,
    unreconstructable: reconstruction.requests.filter((r) => r.status === "unreconstructable").length,
    fingerprintMatches: reconstruction.requests.filter((r) => r.fingerprintStatus === "match").length,
  };
  return {
    reconstruction,
    summary,
    ...(args.inspectRequests === true ? { inspections } : {}),
    ...(args.includeRequestWire === true
      ? {
          export: {
            version: 1,
            source: "offline-request-input-manifests",
            artifactStoreDir: reconstruction.artifactStoreDir,
            summary,
            requests: exportRequests,
          },
        }
      : {}),
  };
}

export async function cmdReplay(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const input = positional[0];
  if (!input) {
    process.stderr.write(
      "usage: codepilot replay <session-id|file.jsonl> [--out script.json] [--execute --cwd DIR] [--tool-mode fixture|live] [--sidecar file] [--inspect-requests] [--requests-out file] [--anthropic-cache] [--artifact-store dir]\n",
    );
    return 2;
  }
  const wantsRequestInspection = flags["inspect-requests"] === true || typeof flags["requests-out"] === "string";
  const events = await loadReplayEvents(input);
  const sidecar = await readSidecar(flags.sidecar as string | undefined);
  const script = applyReplayOverrides(deriveReplayScript(events), sidecar);

  if (wantsRequestInspection && flags.execute !== true) {
    const cwd = typeof flags.cwd === "string" && flags.cwd ? resolve(flags.cwd) : undefined;
    const artifactStoreDir = typeof flags["artifact-store"] === "string" && flags["artifact-store"] ? resolve(flags["artifact-store"] as string) : undefined;
    const offline = await runOfflineRequestInspection({
      events,
      ...(cwd ? { cwd } : {}),
      ...(artifactStoreDir ? { artifactStoreDir } : {}),
      inspectRequests: flags["inspect-requests"] === true,
      includeRequestWire: typeof flags["requests-out"] === "string",
      reconstructAnthropicCache: flags["anthropic-cache"] === true,
    });
    if (typeof flags["requests-out"] === "string") {
      await writeFile(resolve(flags["requests-out"]), `${JSON.stringify(offline.export, null, 2)}\n`, "utf8");
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          mode: "offline-request-reconstruction",
          ...offline.summary,
          ...(offline.inspections ? { requestInspections: offline.inspections } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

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
      inspectRequests: flags["inspect-requests"] === true,
      includeRequestWire: typeof flags["requests-out"] === "string",
      reconstructAnthropicCache: flags["anthropic-cache"] === true,
    });
    if (typeof flags["requests-out"] === "string") {
      if (!summary.requestExport) throw new Error("request wire export was not captured");
      await writeFile(resolve(flags["requests-out"]), `${JSON.stringify(summary.requestExport, null, 2)}\n`, "utf8");
    }
    const { requestExport: _requestExport, ...stdoutSummary } = summary;
    process.stdout.write(`${JSON.stringify(stdoutSummary, null, 2)}\n`);
    return 0;
  }

  const text = `${JSON.stringify(script, null, 2)}\n`;
  if (typeof flags.out === "string") {
    await writeFile(resolve(flags.out), text, "utf8");
  } else {
    process.stdout.write(text);
  }
  return 0;
}

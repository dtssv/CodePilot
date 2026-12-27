import { describe, expect, it } from "vitest";
import { SESSION_FORMAT_VERSION, UnsupportedSessionVersionError, migrateSessionEvents } from "@codepilot/session-store/migrate.js";
import { formatSessionHeaderLine, parseSessionFormatHeader, parseSessionForkOrigin } from "@codepilot/session-store/format.js";
import type { Event } from "../src/types.js";
import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { projectContextEdits } from "@codepilot/context/contextTransform.js";
import { rewoundIndices, visibleHistory } from "@codepilot/context/transcriptView.js";

const v0LegacyPlan = {
  type: "plan",
  steps: [
    { id: "1", title: "inspect", status: "blocked" },
    { id: "2", title: "edit", status: "completed" },
  ],
} as unknown as Event;

const v1BranchedMessage = {
  type: "message",
  id: "m1",
  role: "user",
  content: [{ type: "text", text: "branch here" }],
  nodeId: "n1",
  treeParent: "n0",
  schemaVersion: 1,
} as unknown as Event;

describe("session format compatibility corpus", () => {
  it("v0 corpus: legacy plan statuses migrate and every event receives schemaVersion", () => {
    const result = migrateSessionEvents([v0LegacyPlan], 0, SESSION_FORMAT_VERSION);
    const plan = result.events[0] as Extract<Event, { type: "plan" }>;
    expect(plan.steps.map((s) => s.status)).toEqual(["pending", "completed"]);
    expect(plan.schemaVersion).toBe(1);
  });

  it("v1 corpus: branch-tree metadata is preserved byte-for-byte through migration logic", () => {
    const result = migrateSessionEvents([v1BranchedMessage], 1, SESSION_FORMAT_VERSION);
    expect(result.migrated).toBe(false);
    expect(result.events[0]).toBe(v1BranchedMessage);
  });

  it("header corpus: current and fork headers parse; malformed fork fields are dropped", () => {
    expect(parseSessionFormatHeader(JSON.parse(formatSessionHeaderLine()))).toBe(SESSION_FORMAT_VERSION);
    const forked = JSON.parse(
      formatSessionHeaderLine({
        sessionId: "parent",
        atEventIndex: 3,
        fullHistory: true,
      }),
    );
    expect(parseSessionForkOrigin(forked)).toEqual({
      sessionId: "parent",
      atEventIndex: 3,
      fullHistory: true,
    });
    const malformed = JSON.parse(formatSessionHeaderLine({ sessionId: "parent" }));
    malformed.forkedFrom.atEventIndex = -1;
    malformed.forkedFrom.fullHistory = false;
    expect(parseSessionForkOrigin(malformed)).toEqual({ sessionId: "parent" });
  });

  it("rejection corpus: future and negative versions fail closed", () => {
    expect(() => migrateSessionEvents([], SESSION_FORMAT_VERSION + 1)).toThrow(UnsupportedSessionVersionError);
    expect(() => migrateSessionEvents([], -1)).toThrow(UnsupportedSessionVersionError);
  });

  const msg = (id: string, text: string): Event =>
    ({
      type: "message",
      id,
      role: "user",
      content: [{ type: "text", text }],
    }) as unknown as Event;

  it("net_proxy corpus: control evidence migrates untouched and never enters the model view", () => {
    const proxyEvents = [
      {
        type: "net_proxy",
        kind: "refusal",
        host: "evil.example",
        port: 443,
      } as unknown as Event,
      {
        type: "net_proxy",
        kind: "tunnel",
        host: "api.github.com",
        port: 443,
      } as unknown as Event,
      {
        type: "net_proxy",
        kind: "secret_failure",
        host: "api.github.com",
        header: "authorization",
        source: "command",
        attempts: 7,
        failures: 3,
      } as unknown as Event,
    ];
    // Migration is non-destructive: counters survive byte-for-byte and every
    // event receives schemaVersion like any other row.
    const result = migrateSessionEvents(proxyEvents, 1, SESSION_FORMAT_VERSION);
    expect(result.migrated).toBe(false);
    const failure = result.events[2] as Extract<Event, { type: "net_proxy" }>;
    expect(failure).toMatchObject({
      attempts: 7,
      failures: 3,
      source: "command",
    });
    // visibleHistory is the UI display log (control rows stay visible for
    // renderers that understand them); the model-view boundary is the provider
    // message build. Control evidence never converts into a provider message,
    // regardless of where it lands in the log.
    const mixed = [msg("m1", "keep"), ...proxyEvents, msg("m2", "kept too")];
    const visible = visibleHistory(mixed);
    expect(visible.filter((e) => e.type === "net_proxy")).toHaveLength(3);
    const wire = buildProviderMessages(mixed, [], "next");
    const serialized = JSON.stringify(wire);
    expect(serialized).not.toContain("net_proxy");
    expect(serialized).not.toContain("evil.example");
    expect(serialized).not.toContain("api.github.com");
    expect(serialized).toContain("keep");
    expect(serialized).toContain("kept too");
  });

  it("rewind corpus: the span from the named message through the rewind row is hidden, earlier events survive", () => {
    const events = [
      msg("m1", "keep"),
      msg("m2", "drop"),
      msg("m3", "drop too"),
      { type: "rewind", toMessageId: "m2", label: "back" } as unknown as Event,
      msg("m4", "after"),
    ];
    const visible = visibleHistory(events);
    expect(visible.map((e) => (e as { id?: string }).id)).toEqual(["m1", "m4"]);
    // The rewind span is index-based, not id-based: the rewind row itself is hidden.
    expect(rewoundIndices(events).has(3)).toBe(true);
  });

  it("context_edit corpus: last edit wins, null hides a message but only redacts a tool result", () => {
    const events = [
      msg("m1", "original"),
      {
        type: "context_edit",
        target: "m1",
        replacement: "first",
      } as unknown as Event,
      {
        type: "context_edit",
        target: "m1",
        replacement: "second",
      } as unknown as Event,
      {
        type: "tool_result",
        toolCallId: "tc1",
        name: "bash",
        content: "secret",
      } as unknown as Event,
      {
        type: "context_edit",
        target: "tc1",
        replacement: null,
      } as unknown as Event,
    ];
    const projected = projectContextEdits(events);
    const m1 = projected.find((e) => e.type === "message" && (e as { id?: string }).id === "m1") as Extract<Event, { type: "message" }>;
    expect((m1.content[0] as { text: string }).text).toBe("second");
    const tr = projected.find((e) => e.type === "tool_result") as Extract<Event, { type: "tool_result" }>;
    expect(tr.content).toBe("[content redacted from model context]");
    // Projection is non-destructive: the edit rows themselves stay in the event
    // stream (append-only log) but never render as transcript content.
    expect(projected.some((e) => e.type === "context_edit")).toBe(true);
    expect(events[1]).toMatchObject({
      type: "context_edit",
      replacement: "first",
    });
  });

  it("context_edit corpus: a null edit removes the message from the model view entirely", () => {
    const events = [
      msg("m1", "sensitive"),
      {
        type: "context_edit",
        target: "m1",
        replacement: null,
      } as unknown as Event,
      msg("m2", "kept"),
    ];
    const projected = projectContextEdits(events);
    expect(projected.filter((e) => e.type === "message").map((e) => (e as { id?: string }).id)).toEqual(["m2"]);
  });

  it("combination corpus: rewind and context_edit are orthogonal projections — a rewound message stays hidden even when edited", () => {
    const events = [
      msg("m1", "keep"),
      msg("m2", "drop"),
      {
        type: "context_edit",
        target: "m2",
        replacement: "edited",
      } as unknown as Event,
      { type: "rewind", toMessageId: "m2" } as unknown as Event,
    ];
    const visible = visibleHistory(events);
    const projected = projectContextEdits(visible);
    expect(projected.filter((e) => e.type === "message").map((e) => (e as { id?: string }).id)).toEqual(["m1"]);
  });

  it("control corpus: tool-surface events and branch_summary round-trip migration without rewriting", () => {
    const surface = {
      type: "tool_surface",
      names: ["bash", "read_file"],
    } as unknown as Event;
    const activation = {
      type: "tool_activation",
      names: ["web_fetch"],
    } as unknown as Event;
    const summary = {
      type: "branch_summary",
      nodeId: "n1",
      summary: "branch state",
      upToEventIndex: 4,
    } as unknown as Event;
    const result = migrateSessionEvents([surface, activation, summary], 1, SESSION_FORMAT_VERSION);
    expect(result.migrated).toBe(false);
    expect((result.events[0] as { names: string[] }).names).toEqual(["bash", "read_file"]);
    expect((result.events[1] as { names: string[] }).names).toEqual(["web_fetch"]);
    expect((result.events[2] as { summary: string }).summary).toBe("branch state");
  });
});

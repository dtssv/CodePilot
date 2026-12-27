// Offline request reconstruction proves what can be rebuilt from session
// JSONL + request-input artifacts without executing a keyless replay.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runAgent, type AgentDeps } from "@codepilot/agentloop/agent.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { snapshotProviderRequestWire } from "@codepilot/providers/requestInspection.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import type { Event } from "../src/types.js";
import { reconstructProviderRequestsOffline } from "../src/requestReconstruction.js";
import { liveTranscript } from "@codepilot/context/compaction.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

function baseDeps(dir: string, provider: ScriptedChatProvider, events: Event[]): AgentDeps {
  return {
    provider,
    tools: new ToolRegistry(),
    artifacts: new ArtifactStore(join(dir, "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto-edit" }),
    redactText: redactSecrets,
    config: { provider: "openai", model: "mock" },
    cwd: dir,
    maxTurns: 1,
    systemPrompt: {
      staticPrefix: "static instructions",
      stableContext: "<env>stable</env>",
      volatileSuffix: "now: 2026-01-01T00:00:00Z",
      dynamicSuffix: "",
      full: "",
    },
    onEvent: (e) => void events.push(e),
  };
}

describe("offline provider-request reconstruction", () => {
  it("reconstructs a simple request exactly from JSONL events plus artifacts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      await runAgent({ history: [], userText: "hello" }, deps);

      const result = await reconstructProviderRequestsOffline(events, {
        cwd: dir,
        artifactStoreDir: join(dir, "artifacts"),
      });
      expect(result.requests).toHaveLength(1);
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("exact");
      expect(reconstructed.fingerprintStatus).toBe("match");
      expect(reconstructed.channels.messages.status).toBe("transcript-derived-match");
      expect(reconstructed.channels.systemPrompt.status).toBe("exact-artifact");
      expect(reconstructed.channels.controls.status).toBe("exact-artifact");
      expect(reconstructed.channels.generatedSuffixes.status).toBe("exact-artifact");
      expect(reconstructed.call).toBeDefined();
      expect(snapshotProviderRequestWire(reconstructed.call!)).toEqual(snapshotProviderRequestWire(provider.calls[0]!));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconstructs compaction, branch, hook/permission, bang, and memory-recall inputs exactly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-corpus-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      deps.systemPrompt = {
        ...deps.systemPrompt!,
        volatileSuffix: `${deps.systemPrompt!.volatileSuffix}\n\n<relevant_memories>remember the release freeze</relevant_memories>`,
      };
      const history = [
        {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "inspect the file" }],
          nodeId: "n_old",
          treeParent: "root",
        },
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_old",
              name: "read_file",
              input: { path: "a.txt" },
            },
          ],
        },
        {
          type: "tool_result",
          toolCallId: "call_old",
          name: "read_file",
          content: "rewritten tool output",
          isError: false,
        },
        {
          type: "hook_rewrite",
          hookEvent: "PostToolUse",
          tool: "read_file",
          hook: "redact-output",
          target: "result",
          before: "raw tool output",
          after: "rewritten tool output",
        },
        {
          type: "permission_decision",
          invocationId: "call_old",
          toolCallId: "call_old",
          tool: "read_file",
          decision: "allow",
          source: "mode",
          scope: "once",
          policyVersion: 1,
        },
        {
          type: "user_bash",
          id: "ubang_1",
          command: "echo bang",
          output: "bang\n",
          cancelled: false,
          exitCode: 0,
        },
        {
          type: "compaction",
          summary: "old inspection state",
          keepFrom: 4,
          generation: 1,
          level: "summarize",
        },
        {
          type: "branch_summary",
          summary: "alternative branch explored tests",
          fromNodeId: "n_branch",
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "continue after compaction" }],
          nodeId: "n_forked",
          treeParent: "n_old",
        },
      ] as Event[];
      const projectedHistory = liveTranscript(history);
      await runAgent({ history: projectedHistory, userText: "final question" }, deps);

      const allEvents = [...history, ...events];
      const result = await reconstructProviderRequestsOffline(allEvents, {
        cwd: dir,
        artifactStoreDir: join(dir, "artifacts"),
      });
      expect(result.requests).toHaveLength(1);
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("exact");
      expect(reconstructed.fingerprintStatus).toBe("match");
      expect(snapshotProviderRequestWire(reconstructed.call!)).toEqual(snapshotProviderRequestWire(provider.calls[0]!));

      const wireText = reconstructed
        .call!.messages.flatMap((m) => m.content)
        .map((c) => (c.type === "text" ? c.text : c.type === "tool_result" ? c.content : ""))
        .join("\n");
      expect(wireText).toContain("[Earlier conversation summary]\nold inspection state");
      expect(wireText).toContain("[Branch exploration summary]\nalternative branch explored tests");
      expect(wireText).not.toContain("rewritten tool output");
      expect(wireText).toContain("Ran `echo bang`");
      expect(wireText).toContain("remember the release freeze");
      expect(wireText).not.toContain("raw tool output");
      expect(wireText).not.toContain("permission_decision");
      expect(wireText).not.toContain("hook_rewrite");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconstructs hook rewrites and permission-audited tool results exactly before compaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-hook-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      const history = [
        {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "read it" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_hook",
              name: "read_file",
              input: { path: "secret.txt" },
            },
          ],
        },
        {
          type: "tool_result",
          toolCallId: "call_hook",
          name: "read_file",
          content: "redacted file body",
          isError: false,
        },
        {
          type: "hook_rewrite",
          hookEvent: "PostToolUse",
          tool: "read_file",
          hook: "redact-output",
          target: "result",
          before: "raw file body",
          after: "redacted file body",
        },
        {
          type: "permission_decision",
          invocationId: "call_hook",
          toolCallId: "call_hook",
          tool: "read_file",
          decision: "allow",
          source: "rule",
          scope: "session",
          policyVersion: 1,
        },
      ] as Event[];
      await runAgent({ history, userText: "what did it say?" }, deps);
      const result = await reconstructProviderRequestsOffline([...history, ...events], {
        cwd: dir,
        artifactStoreDir: join(dir, "artifacts"),
      });
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("exact");
      const wireText = reconstructed
        .call!.messages.flatMap((m) => m.content)
        .map((c) => (c.type === "text" ? c.text : c.type === "tool_result" ? c.content : ""))
        .join("\n");
      expect(wireText).toContain("redacted file body");
      expect(wireText).not.toContain("raw file body");
      expect(wireText).not.toContain("permission_decision");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("snapshots full-history-fork raw projections instead of reapplying inherited compaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-fork-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      deps.transcriptProjection = "full-history-fork-raw";
      const history = [
        {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "inherited before compaction" }],
        },
        {
          type: "compaction",
          summary: "inherited parent summary",
          keepFrom: 0,
        },
        {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "inherited after compaction" }],
        },
      ] as Event[];
      // A full-history fork intentionally sends the raw inherited log until
      // the child compacts on its own; do not pre-project through liveTranscript.
      await runAgent({ history, userText: "child question" }, deps);
      const manifest = events.find((e): e is Extract<Event, { type: "request_input" }> => e.type === "request_input");
      expect(manifest?.transcriptProjection).toBe("full-history-fork-raw");
      expect(manifest?.messagesArtifactRef).toMatch(/^art_/);

      const result = await reconstructProviderRequestsOffline([...history, ...events], {
        cwd: dir,
        artifactStoreDir: join(dir, "artifacts"),
      });
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("exact");
      expect(reconstructed.channels.messages.status).toBe("exact-artifact");
      const wireText = JSON.stringify(reconstructed.call!.messages);
      expect(wireText).toContain("inherited before compaction");
      expect(wireText).toContain("inherited parent summary");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconstructs durable micro-fold overlays exactly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-microfold-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      const history = [
        {
          type: "message",
          role: "user",
          content: [{ type: "text", text: "read large" }],
        },
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_large",
              name: "read_file",
              input: { path: "large.txt" },
            },
          ],
        },
        {
          type: "tool_result",
          toolCallId: "call_large",
          name: "read_file",
          content: "FULL_LARGE_BODY",
          isError: false,
        },
        {
          type: "compaction",
          kind: "micro-fold",
          summary: "",
          folds: [
            {
              toolCallId: "call_large",
              content: "[folded large output]",
              originalChars: 15,
              name: "read_file",
            },
          ],
        },
      ] as Event[];
      const projectedHistory = liveTranscript(history);
      await runAgent({ history: projectedHistory, userText: "use the folded result" }, deps);
      const result = await reconstructProviderRequestsOffline([...history, ...events], {
        cwd: dir,
        artifactStoreDir: join(dir, "artifacts"),
      });
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("exact");
      expect(reconstructed.channels.messages.status).toBe("transcript-derived-match");
      const wireText = JSON.stringify(reconstructed.call!.messages);
      expect(wireText).toContain("[folded large output]");
      expect(wireText).not.toContain("FULL_LARGE_BODY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reconstructs resume orphan sealing exactly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-orphan-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      const history = [
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_orphan",
              name: "write_file",
              input: { path: "out.txt" },
            },
          ],
        },
        { type: "tool_started", toolCallId: "call_orphan", name: "write_file" },
      ] as Event[];
      await runAgent({ history, userText: "resume after crash" }, deps);

      const result = await reconstructProviderRequestsOffline([...history, ...events], {
        cwd: dir,
        artifactStoreDir: join(dir, "artifacts"),
      });
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("exact");
      expect(reconstructed.fingerprintStatus).toBe("match");
      const wireText = JSON.stringify(reconstructed.call!.messages);
      expect(wireText).toContain("outcome is UNKNOWN");
      expect(wireText).toContain("Do NOT blindly re-issue");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks reconstruction unavailable when artifact refs cannot be read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "request-reconstruction-missing-"));
    try {
      const provider = new ScriptedChatProvider([textTurn("ok")]);
      const events: Event[] = [];
      const deps = baseDeps(dir, provider, events);
      await runAgent({ history: [], userText: "hello" }, deps);

      const missingStore = join(dir, "missing-artifacts");
      const result = await reconstructProviderRequestsOffline(events, {
        cwd: dir,
        artifactStoreDir: missingStore,
      });
      expect(result.requests).toHaveLength(1);
      const reconstructed = result.requests[0]!;
      expect(reconstructed.status).toBe("unreconstructable");
      expect(reconstructed.channels.controls.status).toBe("missing-artifact");
      expect(reconstructed.channels.systemPrompt.status).toBe("missing-artifact");
      expect(reconstructed.call).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

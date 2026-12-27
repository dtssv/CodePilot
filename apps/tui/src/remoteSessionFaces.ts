/** Remote-session domain faces for the subsystem contract groups, mirroring
 * the core Session domain shape consumers code against. Implementations
 * delegate to the adapter's wire-backed methods or degrade explicitly when
 * the wire cannot express the operation. Extracted so the remote adapter
 * stays under its size budget. */

import { unsupported } from "./sessionFaceDegrade.js";

const unsupportedFace = (face: string, method: string): ((...args: never[]) => never) => unsupported(face, method, "a remote session");

/** Every member of a forked-session reference's face degrades with the same
 * honest failure: the reference carries identity, not capability. A Proxy
 * covers the full domain surface without hand-writing a hundred throws. */
function referenceDegradeFace(face: string): never {
  const where = "a forked-session reference (attach to the session to use it)";
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (prop === "then") return undefined;
        if (typeof prop === "string") return unsupported(face, prop, where);
        return undefined;
      },
    },
  ) as never;
}

/** A remote fork creates the child server-side; the wire returns only its id.
 * Attaching a full RemoteSession (reopen) would pin the child in the daemon
 * through a phantom connection nobody disposes. The contract's consumers use
 * the forked session's identity and re-attach through the normal path, so the
 * honest shape is a reference: correct identity, explicit degradation for any
 * capability use. */
export function forkedSessionReference(id: string, cwd: string): import("@codepilot/core").SessionPublic {
  const where = "a forked-session reference (attach to the session to use it)";
  return {
    id,
    cwd,
    getCwd: () => cwd,
    subscribe: unsupported("meta", "subscribe", where) as never,
    compaction: referenceDegradeFace("compaction"),
    models: referenceDegradeFace("models"),
    modes: referenceDegradeFace("modes"),
    meta: referenceDegradeFace("meta"),
    history: referenceDegradeFace("history"),
    followups: referenceDegradeFace("followups"),
    subagents: referenceDegradeFace("subagents"),
    introspection: referenceDegradeFace("introspection"),
    lifecycle: referenceDegradeFace("lifecycle"),
    turns: referenceDegradeFace("turns"),
    permissions: referenceDegradeFace("permissions"),
    sandbox: referenceDegradeFace("sandbox"),
  };
}

type RemoteFacesSelf = {
  id: string;
  getConfig(): Record<string, unknown>;
  setTurnOverrides(opts?: { model?: string; allowedTools?: string[] }): void;
  getEvents(): import("@codepilot/core").Event[];
  branchFrom(nodeId: string): Promise<unknown>;
  getCwd(): string;
  dispose(): Promise<void>;
  cancel(): void;
  isBusy(): boolean;
  prompt: import("@codepilot/core").SessionTurnsDomain["prompt"];
  steer(text: string, opts?: { interrupt?: boolean }): "steered" | "rejected" | undefined;
  runUserBash(command: string, opts?: { excludeFromContext?: boolean }): Promise<unknown>;
  runBrowserDirect(line: string): Promise<unknown>;
  getUsage(): import("@codepilot/core").SessionUsageSummary;
  getCacheWaste: import("@codepilot/core").SessionIntrospectionDomain["getCacheWaste"];
  getBudgetReport: import("@codepilot/core").SessionIntrospectionDomain["getBudgetReport"];
  getToolInvocationLedger: import("@codepilot/core").SessionIntrospectionDomain["getToolInvocationLedger"];
  getStatusLineConfig(): import("@codepilot/core").StatusLineConfig | undefined;
  listBackgroundSubagents(): ReturnType<import("@codepilot/core").SessionSubagentsDomain["listBackgroundSubagents"]>;
  interruptBackgroundSubagent(sessionId: string): Promise<{ interrupted: boolean }>;
  waitBackgroundSubagent(
    sessionId: string,
  ): Promise<NonNullable<Awaited<ReturnType<import("@codepilot/core").SessionSubagentsDomain["waitBackgroundSubagent"]>>> | null>;
  setPreset: (name: Parameters<import("@codepilot/core").SessionPermissionsDomain["setPreset"]>[0]) => Promise<{
    preset: Parameters<import("@codepilot/core").SessionPermissionsDomain["setPreset"]>[0];
    permissionMode: import("@codepilot/core").PermissionMode;
    sandbox: unknown;
  }>;
  getSandboxStatus(): import("@codepilot/protocol").SandboxStatusWire | null;
  getPermissionProfileSnapshot(): import("@codepilot/core").PermissionProfile | null;
};

type RemoteDomainFaces = {
  meta: import("@codepilot/core").SessionMetaDomain;
  history: import("@codepilot/core").SessionHistoryDomain;
  followups: import("@codepilot/core").SessionFollowUpsDomain;
  subagents: import("@codepilot/core").SessionSubagentsDomain;
  introspection: import("@codepilot/core").SessionIntrospectionDomain;
  lifecycle: import("@codepilot/core").SessionLifecycleDomain;
  turns: import("@codepilot/core").SessionTurnsDomain;
  permissions: import("@codepilot/core").SessionPermissionsDomain;
  sandbox: import("@codepilot/core").SessionSandboxDomain;
};

type RemoteWire = import("@codepilot/protocol/wire-client").WireClient;

function buildMetaFace(self: RemoteFacesSelf, wire: RemoteWire): RemoteDomainFaces["meta"] {
  return {
    getConfig: () => self.getConfig(),
    setTurnOverrides: (o?: { model?: string; allowedTools?: string[] }) => self.setTurnOverrides(o),
    clearTurnOverrides: () => {},
    getTurnOverrides: () => ({ model: null, allowedTools: null }),
    getTitle: () => null as string | null,
    setTitle: async () => {},
    getProjectTrust: () => wire.sessionProjectTrust({ sessionId: self.id }),
    setProjectTrust: async (trusted: boolean) => {
      await wire.sessionSetProjectTrust({ sessionId: self.id, trusted });
    },
    setLabel: async (nodeId: string, label?: string) => {
      await wire.sessionSetLabel({
        sessionId: self.id,
        nodeId,
        ...(label !== undefined ? { label } : {}),
      });
    },
  };
}

function buildHistoryFace(self: RemoteFacesSelf, wireRetry: RemoteWire): RemoteDomainFaces["history"] {
  return {
    getEvents: () => self.getEvents(),
    getHistory: () => self.getEvents(),
    getBranchTree: unsupportedFace("history", "getBranchTree"),
    branchFrom: async (nodeId: string) => {
      await self.branchFrom(nodeId);
    },
    fork: async (atEventIndex?: number) => {
      const res = await wireRetry.sessionHistoryFork({
        sessionId: self.id,
        ...(atEventIndex !== undefined ? { atEventIndex } : {}),
      });
      return forkedSessionReference(res.sessionId, self.getCwd());
    },
    getLeafNodeId: () => undefined as string | undefined,
    undo: () => wireRetry.sessionHistoryUndo({ sessionId: self.id }),
    undoDepth: () => 0,
    redo: () => wireRetry.sessionHistoryRedo({ sessionId: self.id }),
    redoDepth: () => 0,
    rewind: unsupportedFace("history", "rewind"),
    rewindConversation: async (toMessageId?: string, opts?: { files?: boolean }) => {
      return wireRetry.sessionHistoryRewind({
        sessionId: self.id,
        ...(toMessageId !== undefined ? { messageId: toMessageId } : {}),
        ...(opts?.files !== undefined ? { files: opts.files } : {}),
      });
    },
    rewindTargets: async () => {
      return wireRetry.sessionHistoryRewindTargets({ sessionId: self.id });
    },
    listSnapshots: async () =>
      [] as {
        id: string;
        label: string;
        createdAt: string;
        fileCount: number;
      }[],
    snapshot: unsupportedFace("history", "snapshot"),
    editContext: async (target: string, replacement: string | null, opts?: { reason?: string }) => {
      return wireRetry.sessionHistoryEditContext({
        sessionId: self.id,
        target,
        replacement,
        ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
      });
    },
    getSummary: unsupportedFace("history", "getSummary"),
    getRichSummary: unsupportedFace("history", "getRichSummary"),
  };
}

function buildFollowupsFace(self: RemoteFacesSelf, wire: RemoteWire): RemoteDomainFaces["followups"] {
  return {
    listFollowUps: unsupportedFace("followups", "listFollowUps"),
    enqueueFollowUp: unsupportedFace("followups", "enqueueFollowUp"),
    updateFollowUp: async (i: string, t: string) => {
      const res = await wire.promptFollowupUpdate({
        sessionId: self.id,
        id: i,
        text: t,
      });
      return res.updated;
    },
    removeFollowUp: async (i: string) => {
      const res = await wire.promptFollowupRemove({
        sessionId: self.id,
        id: i,
      });
      return res.removed;
    },
    clearFollowUps: () => {},
    sendFollowUpNow: async (i: string) => {
      const res = await wire.promptFollowupSendNow({
        sessionId: self.id,
        id: i,
      });
      return res.delivery === "missing" ? false : res.delivery;
    },
  };
}

function buildSubagentsFace(self: RemoteFacesSelf): RemoteDomainFaces["subagents"] {
  return {
    listBackgroundSubagents: () => self.listBackgroundSubagents(),
    interruptBackgroundSubagent: async (sid: string) => (await self.interruptBackgroundSubagent(sid)).interrupted,
    waitBackgroundSubagent: async (sid: string) => (await self.waitBackgroundSubagent(sid)) ?? undefined,
  };
}

function buildIntrospectionFace(self: RemoteFacesSelf): RemoteDomainFaces["introspection"] {
  return {
    getUsage: () => self.getUsage(),
    getCacheWaste: () => self.getCacheWaste(),
    getBudgetReport: () => self.getBudgetReport(),
    getToolInvocationLedger: () => self.getToolInvocationLedger(),
    getMcpManager: () => null,
    getHookEngine: unsupportedFace("introspection", "getHookEngine"),
    getRuntime: unsupportedFace("introspection", "getRuntime"),
    getRuntimeName: () => "remote",
    getSystemPrompt: () => null,
    getToolNames: () => [] as string[],
    filterToolRegistry: () => {},
    getStatusLineConfig: () => self.getStatusLineConfig(),
    // Remote consumers read the cached snapshot instead — the composite is
    // server-computed and must not be fabricated client-side.
    getEnvironment: unsupportedFace("introspection", "getEnvironment"),
    getRateLimitSnapshot: () => undefined,
    getTornTailRepairs: () => 0,
    getHostSurface: () => "tui" as const,
    setHostSurface: async () => {},
    emitGoalProgress: () => {},
  };
}

function buildLifecycleFace(self: RemoteFacesSelf, wireRetry: RemoteWire): RemoteDomainFaces["lifecycle"] {
  return {
    init: async () => {},
    dispose: () => self.dispose(),
    cancel: () => self.cancel(),
    isCancelling: () => false,
    waitUntilIdle: async () => {},
    resumeInterrupted: async () => "noop" as const,
    canResumeInterrupted: () => false,
    getInterruptedRecovery: () => undefined,
    resumeLastTurn: async () => "noop" as const,
    canResumeLastTurn: () => false,
    reload: () =>
      wireRetry.sessionLifecycleReload({
        sessionId: self.id,
      }) as Promise<never>,
    reloadFromDisk: async () => {},
  };
}

function buildTurnsFace(self: RemoteFacesSelf): RemoteDomainFaces["turns"] {
  return {
    prompt: (text, images, files, opts) => self.prompt(text, images, files, opts),
    steer: (text: string, opts?: { interrupt?: boolean }) => self.steer(text, opts),
    isBusy: () => self.isBusy(),
    lastStopReason: () => undefined,
    runUserBash: (command: string, opts?: { excludeFromContext?: boolean }) => self.runUserBash(command, opts),
    runBrowserDirect: (line: string) => self.runBrowserDirect(line),
    queueSystemCompletionWake: () => {},
  };
}

function buildPermissionsFace(self: RemoteFacesSelf, wire: RemoteWire, wireRetry: RemoteWire): RemoteDomainFaces["permissions"] {
  return {
    getPermissionMode: unsupportedFace("permissions", "getPermissionMode"),
    getPermissionProfile: () => {
      const profile = self.getPermissionProfileSnapshot();
      if (!profile) throw new Error("permission profile is not available yet on a remote session (permissions face)");
      return profile;
    },
    setPermissionMode: (m: never) => {
      void wire.sessionPermissionsSetMode({ sessionId: self.id, mode: m });
      return m;
    },
    getPermissionRules: unsupportedFace("permissions", "getPermissionRules"),
    isIgnoringPersistedAllows: () => false,
    listSavedPermissionRules: async (scope?: "repo" | "user") => {
      return wireRetry.permissionsList({
        sessionId: self.id,
        ...(scope !== undefined ? { scope } : {}),
      } as never) as never;
    },
    addSavedPermissionRule: async (rule: string, effect: "allow" | "ask" | "deny", scope?: "repo" | "user") => {
      const _res = await wire.permissionsAdd({
        sessionId: self.id,
        rule,
        effect,
        ...(scope !== undefined ? { scope } : {}),
      } as never);
      return rule;
    },
    removeSavedPermissionRule: async (rule: string, effect: "allow" | "ask" | "deny", scope?: "repo" | "user") => {
      const res = await wire.permissionsRemove({
        sessionId: self.id,
        rule,
        effect,
        ...(scope !== undefined ? { scope } : {}),
      } as never);
      return (res as { removed?: boolean }).removed ?? false;
    },
    setPreset: (name: Parameters<import("@codepilot/core").SessionPermissionsDomain["setPreset"]>[0]) => self.setPreset(name) as never,
  };
}

function buildSandboxFace(self: RemoteFacesSelf): RemoteDomainFaces["sandbox"] {
  return {
    getSandbox: unsupportedFace("sandbox", "getSandbox"),
    setSandboxMode: unsupportedFace("sandbox", "setSandboxMode"),
    getSandboxStatus: () => {
      const st = self.getSandboxStatus();
      if (!st) throw new Error("sandbox status is not available yet on a remote session (sandbox face)");
      return st as import("@codepilot/core").SandboxStatus;
    },
    addDeliveryRoot: () => {},
    getDeliveryRoots: () => [] as string[],
    expandWritablePath: async (d: string) => d,
  };
}

export function buildRemoteDomainFaces(self: RemoteFacesSelf, wire: RemoteWire, wireRetry: RemoteWire): RemoteDomainFaces {
  return {
    meta: buildMetaFace(self, wire),
    history: buildHistoryFace(self, wireRetry),
    followups: buildFollowupsFace(self, wire),
    subagents: buildSubagentsFace(self),
    introspection: buildIntrospectionFace(self),
    lifecycle: buildLifecycleFace(self, wireRetry),
    turns: buildTurnsFace(self),
    permissions: buildPermissionsFace(self, wire, wireRetry),
    sandbox: buildSandboxFace(self),
  };
}

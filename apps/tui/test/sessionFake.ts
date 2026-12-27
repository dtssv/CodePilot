// Test helper: build a face-shaped fake session from a flat method bag.
// Handlers consume the domain faces (session.introspection.X, session.meta.X,
// …); tests write the methods they care about flat and this distributes them
// onto the right face. Unknown keys pass through at the top level.

const FACE_OF: Record<string, string> = {
  isBusy: "turns",
  isCancelling: "lifecycle",
  prompt: "turns",
  steer: "turns",
  runUserBash: "turns",
  queueSystemCompletionWake: "turns",
  init: "lifecycle",
  dispose: "lifecycle",
  cancel: "lifecycle",
  waitUntilIdle: "lifecycle",
  resumeInterrupted: "lifecycle",
  canResumeInterrupted: "lifecycle",
  getInterruptedRecovery: "lifecycle",
  resumeLastTurn: "lifecycle",
  canResumeLastTurn: "lifecycle",
  reload: "lifecycle",
  reloadFromDisk: "lifecycle",
  getEvents: "history",
  getHistory: "history",
  getBranchTree: "history",
  branchFrom: "history",
  fork: "history",
  undo: "history",
  redo: "history",
  rewind: "history",
  rewindConversation: "history",
  rewindTargets: "history",
  snapshot: "history",
  listSnapshots: "history",
  editContext: "history",
  getSummary: "history",
  getRichSummary: "history",
  getLeafNodeId: "history",
  undoDepth: "history",
  redoDepth: "history",
  listFollowUps: "followups",
  enqueueFollowUp: "followups",
  updateFollowUp: "followups",
  removeFollowUp: "followups",
  clearFollowUps: "followups",
  sendFollowUpNow: "followups",
  listBackgroundSubagents: "subagents",
  interruptBackgroundSubagent: "subagents",
  waitBackgroundSubagent: "subagents",
  getUsage: "introspection",
  getCacheWaste: "introspection",
  getBudgetReport: "introspection",
  getToolInvocationLedger: "introspection",
  getMcpManager: "introspection",
  getHookEngine: "introspection",
  getRuntime: "introspection",
  getRuntimeName: "introspection",
  getSystemPrompt: "introspection",
  getToolNames: "introspection",
  filterToolRegistry: "introspection",
  getStatusLineConfig: "introspection",
  getRateLimitSnapshot: "introspection",
  getTornTailRepairs: "introspection",
  getHostSurface: "introspection",
  setHostSurface: "introspection",
  emitGoalProgress: "introspection",
  getPermissionMode: "permissions",
  setPermissionMode: "permissions",
  getPermissionRules: "permissions",
  isIgnoringPersistedAllows: "permissions",
  listSavedPermissionRules: "permissions",
  addSavedPermissionRule: "permissions",
  removeSavedPermissionRule: "permissions",
  setPreset: "permissions",
  getSandbox: "sandbox",
  setSandboxMode: "sandbox",
  getSandboxStatus: "sandbox",
  addDeliveryRoot: "sandbox",
  getDeliveryRoots: "sandbox",
  expandWritablePath: "sandbox",
  setTitle: "meta",
  setLabel: "meta",
  setProjectTrust: "meta",
  getProjectTrust: "meta",
  setTurnOverrides: "meta",
  clearTurnOverrides: "meta",
  getTurnOverrides: "meta",
  getTitle: "meta",
  getConfig: "meta",
};

/** Distribute a flat method bag onto domain faces; nested face objects in the
 * input merge over the distributed defaults, so overrides can target either
 * shape. */
export function faceify<T extends Record<string, unknown>>(flat: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(flat)) {
    const face = FACE_OF[k];
    if (!face) {
      if (v !== undefined) out[k] = v;
      continue;
    }
    const existing = (out[face] ?? {}) as Record<string, unknown>;
    if (v !== undefined) existing[k] = v;
    out[face] = existing;
  }
  return out as T;
}

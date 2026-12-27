// Wire-backed method groups split out of RemoteSession: MCP runtime/auth,
// provider sign-in, session rename/archive/pin, branch navigation and user
// shell helpers. Delegation only; connection lifecycle stays in RemoteSession.

import type { WireClient } from "@codepilot/protocol/wire-client";

export abstract class RemoteSessionMethods {
  abstract id: string;
  protected abstract readonly wire: WireClient;
  protected abstract readonly wireRetry: WireClient;

  async renameSession(sessionId: string, name: string): Promise<void> {
    await this.wire.sessionRename({ sessionId, name });
  }

  /** Delete a non-live server session: transcript, sidecars, and lock. */
  async deleteSession(sessionId: string): Promise<void> {
    await this.wire.sessionDelete({ sessionId });
  }

  /** Live MCP runtime status for this session, resolved server-side. */
  async mcpRuntime(): Promise<{
    summary: import("@codepilot/core").McpSummary;
    disabled: string[];
    configured: string[];
    exposure: Record<string, string>;
    toolExposure: Record<string, Record<string, string>>;
  }> {
    return await this.wire.mcpRuntime({ sessionId: this.id });
  }

  /** Restart one MCP server in the live session. */
  async mcpReconnect(name: string): Promise<void> {
    await this.wire.mcpReconnect({ sessionId: this.id, name });
  }

  /** Enable/disable one MCP server: persists server-side and reconciles the
   * live manager without a session restart. */
  async mcpToggleLive(name: string, enabled: boolean): Promise<void> {
    await this.wire.mcpToggleLive({ sessionId: this.id, name, enabled });
  }

  /** Set one MCP server's tool exposure: persists server-side and reconciles
   * the live manager — tools re-register under the new reachability. */
  async mcpExposureLive(name: string, exposure: string | undefined): Promise<void> {
    await this.wire.mcpExposureLive({ sessionId: this.id, name, exposure });
  }

  /** Write one tool's exposure override and reconcile the live server. */
  async mcpToolExposureLive(name: string, tool: string, exposure: string | undefined): Promise<void> {
    await this.wire.mcpToolExposureLive({
      sessionId: this.id,
      name,
      tool,
      exposure,
    });
  }

  /** Delete the server's stored OAuth credentials on the remote host. */
  async mcpSignoutLive(name: string): Promise<{ removed: boolean }> {
    return await this.wire.mcpSignoutLive({ sessionId: this.id, name });
  }

  /** Subscription provider sign-in (device flow) on the daemon: start returns
   * the user code immediately, the poll finishes in the background. */
  async copilotAuthStart(): Promise<{
    state: string;
    userCode?: string;
    verificationUri?: string;
    error?: string;
  }> {
    return await this.wire.providerCopilotAuthStart({});
  }

  async copilotAuthStatus(): Promise<{
    state: string;
    userCode?: string;
    verificationUri?: string;
    error?: string;
  }> {
    return await this.wire.providerCopilotAuthStatus({});
  }

  async copilotAuthCancel(): Promise<unknown> {
    return await this.wire.providerCopilotAuthCancel({});
  }

  /** Remove a subscription provider credential on the daemon host. */
  async providerLogout(providerId: string): Promise<{ removed: boolean }> {
    return await this.wire.providerLogout({ providerId });
  }

  /** Generic device-flow sign-in on the daemon host (kimi/xai): start returns
   * the user code immediately, the poll finishes in the background. */
  async deviceAuthStart(providerId: string): Promise<{
    state: string;
    userCode?: string;
    verificationUri?: string;
    error?: string;
  }> {
    return await this.wire.providerDeviceAuthStart({ providerId });
  }

  async deviceAuthStatus(providerId: string): Promise<{
    state: string;
    userCode?: string;
    verificationUri?: string;
    error?: string;
  }> {
    return await this.wire.providerDeviceAuthStatus({ providerId });
  }

  /** User-message fork points for the /fork picker (summaries only). */
  async forkPoints(): Promise<{
    points: Array<{ index: number; text: string }>;
  }> {
    return await this.wire.sessionHistoryForkPoints({ sessionId: this.id });
  }

  /** Fork this session into a new one at the given exclusive event index. */
  async fork(atEventIndex?: number): Promise<{ sessionId: string }> {
    return await this.wire.sessionHistoryFork({
      sessionId: this.id,
      atEventIndex,
    });
  }

  /** Pin/unpin a server session within its workspace. */
  async setSessionPinned(sessionId: string, pinned: boolean): Promise<void> {
    await this.wire.sessionPin({ sessionId, pinned });
  }

  /** Archive/unarchive a server session. */
  async setSessionArchived(sessionId: string, archived: boolean): Promise<void> {
    await this.wire.sessionArchive({ sessionId, archived });
  }

  async getBranchNodes(): Promise<{ nodes: unknown[]; leafId?: string }> {
    return await this.wireRetry.sessionBranchNodes({ sessionId: this.id });
  }

  /** Move the conversation leaf to an earlier node. The transcript reload
   * arrives through the normal event subscription afterwards. */
  /** Kill running user shell commands on the remote session. */
  async abortUserBash(): Promise<{ killed: number }> {
    return await this.wireRetry.sessionAbortUserBash({ sessionId: this.id });
  }

  /** Reload file-backed resources (skills, agents, MCP servers) on the remote
   * session. */
  async reload(): Promise<unknown> {
    return await this.wireRetry.sessionLifecycleReload({ sessionId: this.id });
  }

  async branchFrom(nodeId: string): Promise<unknown> {
    return await this.wireRetry.sessionBranchFrom({
      sessionId: this.id,
      nodeId,
    });
  }

  async setLabel(nodeId: string, label?: string): Promise<unknown> {
    return await this.wireRetry.sessionSetLabel({
      sessionId: this.id,
      nodeId,
      label,
    });
  }

  async branchNodes(): Promise<{
    nodes: Array<{
      id: string;
      parentId?: string;
      index: number;
      category: string;
      text: string;
      userLabel?: string;
    }>;
    leafId?: string;
  }> {
    return await this.wireRetry.sessionBranchNodes({ sessionId: this.id });
  }

  async runUserBash(command: string, opts?: { excludeFromContext?: boolean }): Promise<unknown> {
    return await this.wireRetry.sessionUserBash({
      sessionId: this.id,
      command,
      excludeFromContext: opts?.excludeFromContext === true,
    });
  }

  async runBrowserDirect(line: string): Promise<unknown> {
    return await this.wireRetry.sessionBrowserDirect({
      sessionId: this.id,
      line,
    });
  }
}

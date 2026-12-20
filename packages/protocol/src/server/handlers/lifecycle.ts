import { teardownBrowserHosts } from "./browserHost.js";
import { currentInstalledVersion, PROVIDER_NAMES } from "@codepilot/core";
import {
  ErrorCode,
  PROTOCOL_MINOR,
  negotiateProtocolVersion,
  RpcError,
} from "../../rpc.js";
import { assertCwdInGrantScope, type ServerContext } from "../context.js";
import { stopWatcher } from "./workspace.js";
import { releaseSession } from "../liveSessions.js";
import type { InitializeParams, InitializeResult } from "../wireTypes.js";
import { SUPPORTED_MODES } from "../supportedModes.js";

export function defaultCapabilities(): InitializeResult["capabilities"] {
  return {
    tools: [
      "bash",
      "read_file",
      "write_file",
      "edit_file",
      "glob",
      "grep",
      "ls",
      "plan",
      "memory_write",
      "task",
      "read_artifact",
      "web_fetch",
    ],
    providers: [...PROVIDER_NAMES],
    modes: [...SUPPORTED_MODES],
    config: true,
    setModel: true,
    workspacePick: true,
    remoteControl: false,
    git: true,
    // Fine-grained feature advertisement. Every key here is a build-level fact
    // (these subsystems ship in this engine); a client MUST treat an absent
    // key — including the whole map being absent — as unsupported.
    features: {
      task: true,
      team: true,
      teamIsolation: true,
      backgroundSubagents: true,
      goalLoops: true,
      hooks: true,
      mcp: true,
      inlineCompletion: true,
      terminal: true,
      workspaceWatch: true,
      memoryWrite: true,
      sessionCompactionDomain: true,
    },
  };
}

export async function handleInitialize(
  ctx: ServerContext,
  params: InitializeParams,
): Promise<InitializeResult> {
  if (!params || typeof params !== "object") {
    throw new RpcError(ErrorCode.InvalidParams, "initialize params required");
  }
  const negotiated = negotiateProtocolVersion(params.protocolVersion);
  if (!negotiated.ok) {
    throw new RpcError(
      ErrorCode.ProtocolVersionMismatch,
      negotiated.reason,
      { supported: negotiated.supported },
    );
  }
  // Hard client requirements fail the handshake with every missing key named —
  // a feature the server lacks would otherwise surface as an opaque RPC error
  // mid-session. Unknown/absent server keys count as missing (safe direction).
  if (params.requiredFeatures && params.requiredFeatures.length > 0) {
    const advertised = ctx.capabilities?.features ?? {};
    const missing = params.requiredFeatures.filter((f) => advertised[f] !== true);
    if (missing.length > 0) {
      throw new RpcError(
        ErrorCode.MissingCapabilities,
        `server is missing required capabilities: ${missing.join(", ")}`,
        { missing },
      );
    }
  }
  ctx.clientCapabilities = params.clientCapabilities ?? {};
  if (params.cwd && typeof params.cwd === "string") {
    // A scoped remote grant may only set its default cwd to an authorized
    // workspace — otherwise every cwd-defaulting RPC would silently operate
    // outside the grant.
    assertCwdInGrantScope(ctx, params.cwd);
    ctx.defaultCwd = params.cwd;
  }
  if (params.permissionMode) {
    ctx.defaultPermissionMode = params.permissionMode;
  }
  ctx.initialized = true;
  return {
    protocolVersion: negotiated.version,
    protocolMinor: PROTOCOL_MINOR,
    capabilities: ctx.capabilities,
    serverInfo: {
      name: "codepilot",
      version: currentInstalledVersion(),
      channel: "engine",
    },
  };
}

/** Release every session this connection owns. Soft by default (busy runs
 * survive); pass `{ force: true }` from shutdown to cancel everything. */
export async function teardown(
  ctx: ServerContext,
  opts: { force?: boolean } = {},
): Promise<void> {
  stopWatcher(ctx);
  teardownBrowserHosts(ctx);
  ctx.terminals.disposeAll();
  for (const id of Array.from(ctx.sessions.keys())) {
    await releaseSession(ctx, id, opts);
  }
  ctx.sessionSubs.clear();
}

export async function handleShutdown(
  ctx: ServerContext,
): Promise<Record<string, never>> {
  // Client asked to shut down this connection for real — cancel busy runs too.
  await teardown(ctx, { force: true });
  // Tear the peer down after the response is sent.
  setImmediate(() => {
    void ctx.peer.close();
  });
  return {};
}
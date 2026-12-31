import { deleteMemoryFile, listMemoryFiles, type MemoryFileInfo, type MemoryFileScope } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertCwdInGrantScope, assertInitialized, type ServerContext } from "../context.js";

export async function handleMemoryList(ctx: ServerContext, params?: { cwd?: string | undefined }): Promise<{ entries: MemoryFileInfo[] }> {
  assertInitialized(ctx);
  if (ctx.remoteGrant) {
    throw new RpcError(ErrorCode.InvalidRequest, "Memory management is not available over remote control");
  }
  if (params?.cwd !== undefined) assertCwdInGrantScope(ctx, params.cwd);
  const cwd = params?.cwd?.trim() || ctx.defaultCwd;
  return { entries: await listMemoryFiles(cwd) };
}

export async function handleMemoryDelete(
  ctx: ServerContext,
  params: { cwd?: string | undefined; scope: MemoryFileScope; name: string },
): Promise<{ removed: boolean }> {
  assertInitialized(ctx);
  if (ctx.remoteGrant) {
    throw new RpcError(ErrorCode.InvalidRequest, "Memory management is not available over remote control");
  }
  if (params?.cwd !== undefined) assertCwdInGrantScope(ctx, params.cwd);
  const cwd = params.cwd?.trim() || ctx.defaultCwd;
  try {
    return { removed: await deleteMemoryFile(cwd, params.scope, params.name) };
  } catch (err) {
    throw new RpcError(ErrorCode.InvalidParams, err instanceof Error ? err.message : String(err));
  }
}

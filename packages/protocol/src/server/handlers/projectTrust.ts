/**
 * Project trust by folder, so a client can ask before it opens a session.
 */
import { applyProjectTrust, isBroadFolder, type ProjectTrust, projectTrust, setProjectTrust } from "@codepilot/core";
import { assertCwdInGrantScope, assertInitialized, type ServerContext } from "../context.js";
import { liveSessions } from "../liveSessions.js";

export function handleWorkspaceTrust(ctx: ServerContext, params: { cwd: string }): ProjectTrust & { broad: boolean } {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params.cwd);
  return { ...projectTrust(params.cwd), broad: isBroadFolder(params.cwd) };
}

/** Records the decision and applies it to every open session it concerns. */
export async function handleWorkspaceSetTrust(ctx: ServerContext, params: { cwd: string; trusted: boolean }): Promise<ProjectTrust & { broad: boolean }> {
  assertInitialized(ctx);
  assertCwdInGrantScope(ctx, params.cwd);
  const trustedAt = (cwd: string): boolean => projectTrust(cwd).trusted;
  const open = [...liveSessions.values()].map(({ session }) => ({
    session,
    before: trustedAt(session.getCwd()),
  }));
  setProjectTrust(params.cwd, params.trusted);
  const affected = open.filter(({ session, before }) => trustedAt(session.getCwd()) !== before);
  await Promise.all(affected.map(({ session }) => applyProjectTrust(session)));
  return { ...projectTrust(params.cwd), broad: isBroadFolder(params.cwd) };
}

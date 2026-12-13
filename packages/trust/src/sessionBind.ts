// Session-facing wiring for the project-trust gate: state exposure, decision
// persistence with config reload, and the startup notice explaining what an
// untrusted project is not loading.

import type { Event } from "@codepilot/contracts/events.js";
import { openTrustStore, projectTrustStateFor } from "./projectTrust.js";

export interface TrustHost {
  cwd: string;
  readOnly: boolean;
  lifecycle?: { reload?(): Promise<unknown> };
  emitSystemNotice?(input: { id: string; kind: string; text: string }): void;
}

/** One-line state for RPC/UI surfaces: what was resolved, what it means. */
export function projectTrustState(host: TrustHost): {
  trusted: boolean;
  undecided: boolean;
  resourcesPresent: boolean;
} {
  return projectTrustStateFor(host.cwd);
}

/** Persist a trust decision for this session's project and reload so the
 * newly-trusted resources take effect in the live session. */
export async function setProjectTrustImpl(host: TrustHost, trusted: boolean): Promise<void> {
  if (host.readOnly) throw new Error("cannot change trust on a read-only session");
  openTrustStore().set(host.cwd, trusted);
  await host.lifecycle?.reload?.();
}

const NOTICE_ID = "project-trust-untrusted";

/** Emit the durable startup notice once per session when project resources
 * are gated. Emission is id-keyed; repeat emissions for the same session are
 * dropped by the notice pipeline. */
export function emitUntrustedNotice(host: TrustHost): void {
  const t = projectTrustStateFor(host.cwd);
  if (t.trusted || !t.resourcesPresent || !host.emitSystemNotice) return;
  host.emitSystemNotice({
    id: NOTICE_ID,
    kind: "project_trust",
    text:
      `Project not trusted: .codepilot config, .mcp.json, project skills/plugins/commands and ` +
      `workspace instructions (AGENTS.md/CODEPILOT.md) are NOT loaded for this session. ` +
      `Run /trust to trust this project and reload.`,
  });
}

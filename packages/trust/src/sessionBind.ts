// Session-facing side of project trust: reading the state, recording a decision
// and telling the user what is being held back.

import { type ProjectTrust, projectTrust, setProjectTrust } from "./projectTrust.js";

export interface TrustHost {
  cwd: string;
  readOnly: boolean;
  turns?: { isBusy(): boolean } | undefined;
  lifecycle?: { reload?(): Promise<unknown>; waitUntilIdle?(): Promise<void> } | undefined;
  emitSystemNotice?: ((input: { id: string; kind: string; text: string }) => void) | undefined;
}

export function projectTrustState(host: TrustHost): ProjectTrust {
  return projectTrust(host.cwd);
}

/** Bring the running session in line with the current decision. During a turn
 * the reload waits for it to end, without holding up the caller. */
export async function applyProjectTrust(host: Pick<TrustHost, "turns" | "lifecycle" | "emitSystemNotice">): Promise<void> {
  if (!host.turns?.isBusy()) {
    await host.lifecycle?.reload?.();
    return;
  }
  void (async () => {
    // Another turn may start between becoming idle and reloading.
    while (host.turns?.isBusy()) await host.lifecycle?.waitUntilIdle?.();
    await host.lifecycle?.reload?.();
  })().catch((err: unknown) => {
    host.emitSystemNotice?.({
      id: "project-trust-reload-failed",
      kind: "project_trust",
      text: `The changed project trust could not be applied to this session: ${err instanceof Error ? err.message : String(err)}`,
    });
  });
}

/** Records the decision and applies it to the running session. */
export async function setProjectTrustImpl(host: TrustHost, trusted: boolean): Promise<void> {
  if (host.readOnly) throw new Error("cannot change trust on a read-only session");
  setProjectTrust(host.cwd, trusted);
  await applyProjectTrust(host);
}

const IGNORED_REASONS: Record<string, string> = {
  "user-only": "only your own config can set this",
  untrusted: "applies once the project is trusted",
  invalid: "invalid value",
  "env-reference": "project files cannot read environment variables",
  "name-taken": "you already have a server with this name",
};

/** Tell the user which project settings did not take effect. */
export function emitIgnoredProjectSettings(
  host: TrustHost,
  ignored: readonly {
    source: string;
    settings: readonly { path: string; reason: string }[];
  }[],
): void {
  if (ignored.length === 0) return;
  const parts = ignored.map(({ source, settings }) => `${source}: ${settings.map((s) => `${s.path} (${IGNORED_REASONS[s.reason] ?? s.reason})`).join(", ")}`);
  const text = `These project settings were not applied: ${parts.join("; ")}`;
  host.emitSystemNotice?.({
    id: `project-config-ignored:${text}`,
    kind: "project_trust",
    text,
  });
}

/** One notice per session while project files are held back. */
export function emitUntrustedNotice(host: TrustHost): void {
  const { trusted, resourcesPresent } = projectTrust(host.cwd);
  if (trusted || !resourcesPresent) return;
  host.emitSystemNotice?.({
    id: "project-trust-untrusted",
    kind: "project_trust",
    text:
      "This project is not trusted, so its config, hooks, MCP servers, skills, plugins and instruction files " +
      "are not loaded. Its deny and ask rules still apply. The user can trust it with /trust.",
  });
}

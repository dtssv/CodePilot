/**
 * Shared session-environment header formatting. The server composes the
 * environment answer once (session/environment); every client renders it
 * through this projection, so the phrasing of provider, search backend and
 * sandbox posture is identical across TUI/Web/Desktop by construction —
 * no client invents its own wording for the same facts.
 *
 * Honesty rules enforced here:
 * - auto search resolution says "auto" — the fallback chain head is a
 *   starting point, not a guarantee of which backend answers a given query;
 * - degraded sandbox enforcement is never hidden behind the backend name;
 * - sandbox mode off renders as unsandboxed rather than implying confinement.
 */

export interface EnvironmentHeaderInput {
  model: string;
  providerId?: string | undefined;
  provider?: string | undefined;
  search: {
    backend: string;
    mode: "auto" | "explicit";
    keyed: boolean;
    engineId?: string | undefined;
  };
  profile: {
    sandboxMode: string;
    backend: string;
    enforcement: "full" | "partial" | "unavailable";
    network: { mode: string };
  };
}

/** Compact display segments, ordered stable: endpoint, search, sandbox. */
export function environmentHeaderSegments(env: EnvironmentHeaderInput): string[] {
  const endpoint = env.provider ? `${env.provider}/${env.model}` : env.model;

  const engine = env.search.engineId ?? env.search.backend;
  const auto = env.search.mode === "auto" ? "·auto" : "";
  const search = `search ${engine}${auto}`;

  let sandbox: string;
  if (env.profile.sandboxMode === "off") {
    sandbox = "sandbox off";
  } else if (env.profile.enforcement === "unavailable" || env.profile.backend === "none") {
    sandbox = `sandbox unavailable (${env.profile.sandboxMode})`;
  } else {
    const partial = env.profile.enforcement === "partial" ? "·partial" : "";
    sandbox = `${env.profile.backend} ${env.profile.sandboxMode}${partial}`;
  }

  return [endpoint, search, sandbox];
}

/** Single-line form for clients with one row of header real estate. */
export function environmentHeaderLine(env: EnvironmentHeaderInput): string {
  return environmentHeaderSegments(env).join("  ·  ");
}

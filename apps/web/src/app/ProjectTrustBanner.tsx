import { projectTrustCopy, projectTrustFailedCopy } from "@codepilot/ui-kit";
import { type ReactElement, useEffect, useState } from "react";
import type { Codepilot } from "../state/useCodepilot.js";

type TrustState = {
  trusted: boolean;
  undecided: boolean;
  resourcesPresent: boolean;
  broad?: boolean | undefined;
};

/** Workspaces the user deferred this app session. Module scope survives
 * layout remounts so "Decide later" stays dismissed until the next launch. */
const deferredTrust = new Set<string>();

function trustKey(cwd: string): string {
  return cwd.replace(/[\\/]+$/, "").toLowerCase();
}

/** Desktop opens a project as an explicit user action, so an undecided project
 * is trusted automatically there; only the TUI prompts for new directories. */
export function shouldAutoTrustProject(trust: TrustState | undefined, autoTrust: boolean): boolean {
  return autoTrust && trust?.undecided === true && trust.resourcesPresent === true && trust.broad !== true;
}

export function ProjectTrustBanner({ cp, autoTrust = false }: { cp: Codepilot; autoTrust?: boolean }): ReactElement | null {
  const cwd = cp.state.cwd;
  const connected = cp.state.connection === "connected";
  const [trust, setTrust] = useState<TrustState | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [later, setLater] = useState(() => (cwd ? deferredTrust.has(trustKey(cwd)) : false));

  useEffect(() => {
    if (!connected || !cwd) {
      setTrust(undefined);
      return;
    }
    let cancelled = false;
    setLater(deferredTrust.has(trustKey(cwd)));
    void cp.client.workspaceTrust(cwd).then(
      (next) => {
        if (cancelled) return;
        setTrust(next);
        if (!shouldAutoTrustProject(next, autoTrust)) return;
        void cp.client.workspaceSetTrust(cwd, true).then(
          (updated) => {
            if (!cancelled) setTrust(updated);
          },
          (err: unknown) => {
            if (!cancelled) cp.notify?.(projectTrustFailedCopy(err));
          },
        );
      },
      () => {
        if (!cancelled) setTrust(undefined);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [connected, cwd, cp.client, autoTrust, cp.notify]);

  if (!cwd || !trust || !trust.resourcesPresent) return null;
  const copy = projectTrustCopy();

  const decide = (trusted: boolean): void => {
    setError(undefined);
    void cp.client.workspaceSetTrust(cwd, trusted).then(
      (next) => setTrust(next),
      (err: unknown) => setError(projectTrustFailedCopy(err)),
    );
  };

  // Trusted/declined projects keep a compact control so the decision is
  // reversible, and a broad-folder warning stays visible while trusted.
  if (!trust.undecided) {
    return (
      <div
        className={`mb-2 flex flex-wrap items-center gap-2 rounded-sm px-3 py-1.5 text-[11px] ${
          trust.broad ? "bg-[var(--color-warn-dim)] text-[var(--color-ink)]" : "text-[var(--color-ink-faint)]"
        }`}
      >
        <span>{trust.trusted ? copy.trusted : copy.declined}</span>
        {trust.broad ? <span className="text-[var(--color-warn)]">{copy.broadFolder}</span> : null}
        {trust.trusted ? (
          <button type="button" className="cp-btn px-2 py-0.5 text-[11px]" onClick={() => decide(false)}>
            {copy.revoke}
          </button>
        ) : (
          <button type="button" className="cp-btn px-2 py-0.5 text-[11px]" onClick={() => decide(true)}>
            {copy.trust}
          </button>
        )}
        {error ? <span className="text-[var(--color-warn)]">{error}</span> : null}
      </div>
    );
  }

  if (autoTrust || later) return null;

  return (
    <div className="mb-2 rounded-sm bg-[var(--color-warn-dim)] px-3 py-2 text-[12px] text-[var(--color-ink)]">
      <div className="font-medium">{copy.question}</div>
      <div className="mt-1 text-[var(--color-ink-faint)]">{copy.explanation}</div>
      {trust.broad ? <div className="mt-1 text-[var(--color-warn)]">{copy.broadFolder}</div> : null}
      {error ? <div className="mt-1 text-[var(--color-warn)]">{error}</div> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="cp-btn-primary px-2.5 py-0.5 text-[11px]" onClick={() => decide(true)}>
          {copy.trust}
        </button>
        <button type="button" className="cp-btn px-2.5 py-0.5 text-[11px]" onClick={() => decide(false)}>
          {copy.decline}
        </button>
        <button
          type="button"
          className="cp-btn px-2.5 py-0.5 text-[11px]"
          onClick={() => {
            deferredTrust.add(trustKey(cwd));
            setLater(true);
          }}
        >
          {copy.later}
        </button>
      </div>
    </div>
  );
}

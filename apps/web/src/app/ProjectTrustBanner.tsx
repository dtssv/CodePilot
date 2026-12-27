import { useEffect, useState, type ReactElement } from "react";
import { PROJECT_TRUST_COPY, projectTrustFailedCopy } from "@codepilot/ui-kit";
import type { Codepilot } from "../state/useCodepilot.js";

type TrustState = {
  trusted: boolean;
  undecided: boolean;
  resourcesPresent: boolean;
};

export function ProjectTrustBanner({ cp }: { cp: Codepilot }): ReactElement | null {
  const cwd = cp.state.cwd;
  const connected = cp.state.connection === "connected";
  const [trust, setTrust] = useState<TrustState | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [later, setLater] = useState(false);

  useEffect(() => {
    if (!connected || !cwd) {
      setTrust(undefined);
      return;
    }
    let cancelled = false;
    setLater(false);
    void cp.client.workspaceTrust(cwd).then(
      (next) => {
        if (!cancelled) setTrust(next);
      },
      () => {
        if (!cancelled) setTrust(undefined);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [connected, cwd, cp.client]);

  if (later || !trust?.undecided || !trust.resourcesPresent) return null;

  const decide = (trusted: boolean): void => {
    setError(undefined);
    void cp.client.workspaceSetTrust(cwd, trusted).then(
      (next) => setTrust(next),
      (err: unknown) => setError(projectTrustFailedCopy(err)),
    );
  };

  return (
    <div className="mb-2 rounded-sm bg-[var(--color-warn-dim)] px-3 py-2 text-[12px] text-[var(--color-ink)]">
      <div className="font-medium">{PROJECT_TRUST_COPY.question}</div>
      <div className="mt-1 text-[var(--color-ink-faint)]">{PROJECT_TRUST_COPY.explanation}</div>
      {error ? <div className="mt-1 text-[var(--color-warn)]">{error}</div> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="cp-btn-primary px-2.5 py-0.5 text-[11px]" onClick={() => decide(true)}>
          {PROJECT_TRUST_COPY.trust}
        </button>
        <button type="button" className="cp-btn px-2.5 py-0.5 text-[11px]" onClick={() => decide(false)}>
          {PROJECT_TRUST_COPY.decline}
        </button>
        <button type="button" className="cp-btn px-2.5 py-0.5 text-[11px]" onClick={() => setLater(true)}>
          {PROJECT_TRUST_COPY.later}
        </button>
      </div>
    </div>
  );
}

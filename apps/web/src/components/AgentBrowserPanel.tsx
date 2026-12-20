// Agent-controlled browser surface: the visible half of the controlled-browser
// consent model. NEVER unmounts on desktop surfaces — a webview outside the
// DOM can neither navigate nor render, so closing the panel parks the whole
// surface offscreen instead of unmounting it: the browser keeps working (the
// user chose not to watch; the stop button is the actual revocation), and
// re-opening shows the live state again. The panel opens on its own when the
// agent starts browsing — watching the browser work IS the consent surface.

import { useEffect, useState } from "react";

import { browserHostAgentActive, onBrowserHostAgentActive } from "../browser/hostClient.js";
import { t } from "../i18n.js";
import { XIcon } from "./Icons.js";

export function AgentBrowserPanel({
  open,
  onClose,
  onStop,
  containerRef,
}: {
  open: boolean;
  onClose(): void;
  onStop(): void;
  containerRef: React.RefObject<HTMLDivElement>;
}): React.ReactElement {
  const [active, setActive] = useState(browserHostAgentActive());

  useEffect(() => onBrowserHostAgentActive(setActive), []);

  // Parked offscreen while closed: real dimensions keep the webviews rendering
  // (capturePage/input keep working), invisible to the user either way.
  const parked = "absolute -left-[10000px] top-0 h-[800px] w-[600px]";
  const docked = "relative flex h-full w-[30rem] shrink-0 flex-col border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)]";

  return (
    <aside aria-hidden={!open} className={open ? docked : parked}>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3">
        {active ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-[var(--color-text-secondary)]">
            <span className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--color-accent,#6366f1)]" />
            {t("Agent is controlling this browser")}
          </span>
        ) : (
          <span className="min-w-0 flex-1 text-[12px] text-[var(--color-text-secondary)]">
            {t("Browser")}
          </span>
        )}
        {active && (
          <button
            type="button"
            className="cp-icon-btn shrink-0 px-2 text-[11px]"
            title={t("Stop the agent's browser — further actions fail until it is re-offered")}
            onClick={onStop}
          >
            {t("Stop")}
          </button>
        )}
        <button type="button" className="cp-icon-btn shrink-0" title={t("Close")} onClick={onClose}>
          <XIcon className="h-4 w-4" />
        </button>
      </div>
      <div ref={containerRef} className="min-h-0 flex-1 [&>webview]:h-full [&>webview]:w-full" />
    </aside>
  );
}

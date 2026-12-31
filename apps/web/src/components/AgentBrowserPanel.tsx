// Agent-controlled browser surface: the visible half of the controlled-browser
// consent model. NEVER unmounts on desktop surfaces — a webview outside the
// DOM can neither navigate nor render, so closing the panel parks the whole
// surface offscreen instead of unmounting it: the browser keeps working (the
// user chose not to watch; the stop button is the actual revocation), and
// re-opening shows the live state again. The panel opens on its own when the
// agent starts browsing — watching the browser work IS the consent surface.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import { t } from "../i18n.js";
import { ArrowRightIcon, RefreshIcon, XIcon } from "./Icons.js";

/** The Electron `<webview>` DOM element's navigation surface. User-driven
 * navigation here is a direct local action — the daemon's generation tracking
 * already keys off the same `did-navigate` events the host forwards, so
 * state stays coherent whichever side drives. */
interface WebviewNavElement extends HTMLElement {
  loadURL(url: string): Promise<void>;
  getURL(): string;
  canGoBack(): boolean;
  canGoForward(): boolean;
  goBack(): void;
  goForward(): void;
  reload(): void;
}

function activeWebview(container: HTMLElement | null): WebviewNavElement | null {
  if (!container) return null;
  const views = [...container.querySelectorAll("webview")] as WebviewNavElement[];
  // The host shows only the tab the agent is operating on (others are
  // display:none); pick that visible webview so chrome and actions match it.
  for (let i = views.length - 1; i >= 0; i--) {
    const view = views[i]!;
    if (view.style.display !== "none") return view;
  }
  return null;
}

function normalizeAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function BrowserNavBar({
  container,
  hasView,
  canBack,
  canFwd,
  address,
  navUrl,
  addressFocused,
  onAddressChange,
  onNavigate,
}: {
  container: HTMLDivElement;
  hasView: boolean;
  canBack: boolean;
  canFwd: boolean;
  address: string;
  navUrl: string;
  addressFocused: React.MutableRefObject<boolean>;
  onAddressChange(value: string): void;
  onNavigate(raw: string): void;
}): React.ReactElement {
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-[var(--color-edge-subtle)] px-2">
      <button
        type="button"
        className="cp-icon-btn shrink-0 disabled:opacity-30"
        title={t("Back")}
        disabled={!canBack}
        onClick={() => activeWebview(container)?.goBack()}
      >
        <ArrowRightIcon className="h-3.5 w-3.5 rotate-180" />
      </button>
      <button
        type="button"
        className="cp-icon-btn shrink-0 disabled:opacity-30"
        title={t("Forward")}
        disabled={!canFwd}
        onClick={() => activeWebview(container)?.goForward()}
      >
        <ArrowRightIcon className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        className="cp-icon-btn shrink-0 disabled:opacity-30"
        title={t("Reload")}
        disabled={!hasView}
        onClick={() => activeWebview(container)?.reload()}
      >
        <RefreshIcon className="h-3.5 w-3.5" />
      </button>
      <input
        type="text"
        className="min-w-0 flex-1 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-2 py-1 text-[12px] text-[var(--color-ink)] outline-none focus:border-[var(--color-ink)] disabled:opacity-50"
        placeholder={hasView ? t("Enter a URL") : t("No page yet — the agent opens one when browsing")}
        value={address}
        disabled={!hasView}
        onFocus={() => {
          addressFocused.current = true;
        }}
        onBlur={() => {
          addressFocused.current = false;
        }}
        onChange={(e) => onAddressChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onNavigate(address);
          if (e.key === "Escape") {
            onAddressChange(navUrl === "about:blank" ? "" : navUrl);
            (e.target as HTMLInputElement).blur();
          }
        }}
        spellCheck={false}
      />
    </div>
  );
}

export function AgentBrowserPanel({
  open,
  active,
  onClose,
  onStop,
  container,
}: {
  open: boolean;
  active: boolean;
  onClose(): void;
  onStop(): void;
  /** Persistent per-session webview container owned by the browser
   * integration hook. The panel mounts it into its body; parking the panel
   * offscreen keeps the same element (and its webviews) in the DOM. */
  container: HTMLDivElement;
}): React.ReactElement {
  const mountRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    mount.appendChild(container);
    return () => {
      if (container.parentNode === mount) mount.removeChild(container);
    };
  }, [container]);

  // Navigation chrome state: tracks the newest webview in the container
  // (the agent's most recent tab). Events rebind as webviews come and go —
  // the observer covers tab creation, the listeners cover navigation.
  const [navUrl, setNavUrl] = useState("");
  const [canBack, setCanBack] = useState(false);
  const [canFwd, setCanFwd] = useState(false);
  const [hasView, setHasView] = useState(false);
  const [address, setAddress] = useState("");
  const addressFocused = useRef(false);

  useEffect(() => {
    let bound: WebviewNavElement | null = null;
    const viewEvents = ["did-navigate", "did-navigate-in-page", "did-start-loading", "did-stop-loading", "dom-ready"] as const;
    const sync = () => {
      const view = activeWebview(container);
      setHasView(view !== null);
      if (!view) {
        setNavUrl("");
        setCanBack(false);
        setCanFwd(false);
        return;
      }
      try {
        const url = view.getURL();
        setNavUrl(url);
        setCanBack(view.canGoBack());
        setCanFwd(view.canGoForward());
        if (!addressFocused.current) setAddress(url === "about:blank" ? "" : url);
      } catch {
        // webview not yet attached to a guest — treat as absent
      }
    };
    const rebind = () => {
      const view = activeWebview(container);
      if (view === bound) {
        sync();
        return;
      }
      if (bound) {
        for (const type of viewEvents) bound.removeEventListener(type, sync);
      }
      bound = view;
      if (view) {
        for (const type of viewEvents) view.addEventListener(type, sync);
      }
      sync();
    };
    const observer = new MutationObserver(rebind);
    observer.observe(container, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "hidden"] });
    rebind();
    return () => {
      observer.disconnect();
      if (bound) {
        for (const type of viewEvents) bound.removeEventListener(type, sync);
      }
    };
  }, [container]);

  const navigate = useCallback(
    (raw: string) => {
      const view = activeWebview(container);
      const url = normalizeAddress(raw);
      if (!view || !url) return;
      setAddress(url);
      void view.loadURL(url).catch(() => undefined);
    },
    [container],
  );

  // Parked offscreen while closed: real dimensions keep the webviews rendering
  // (capturePage/input keep working), invisible to the user either way.
  const parked = "absolute -left-[10000px] top-0 h-[800px] w-[600px]";
  const docked = "relative flex h-full shrink-0 flex-col border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)]";

  // User-resizable width: desktop-optimized sites break in a narrow viewport,
  // so the panel must grow to fit them. Persisted across restarts.
  const [width, setWidth] = useState(() => {
    const saved = Number(window.localStorage.getItem("codepilot.browserPanelWidth"));
    return Number.isFinite(saved) && saved >= 320 ? saved : 640;
  });
  const dragState = useRef<{ startX: number; startWidth: number } | null>(null);
  const onDragStart = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault();
      dragState.current = { startX: e.clientX, startWidth: width };
      const onMove = (ev: MouseEvent) => {
        const start = dragState.current;
        if (!start) return;
        const max = Math.floor(window.innerWidth * 0.85);
        const next = Math.min(max, Math.max(320, start.startWidth + (start.startX - ev.clientX)));
        setWidth(next);
      };
      const onUp = (ev: MouseEvent) => {
        const start = dragState.current;
        if (start) {
          const max = Math.floor(window.innerWidth * 0.85);
          const finalWidth = Math.min(max, Math.max(320, start.startWidth + (start.startX - ev.clientX)));
          window.localStorage.setItem("codepilot.browserPanelWidth", String(finalWidth));
        }
        dragState.current = null;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [width],
  );

  return (
    <aside aria-hidden={!open} className={open ? docked : parked} style={open ? { width } : undefined}>
      {open ? <div onMouseDown={onDragStart} className="absolute left-0 top-0 z-10 h-full w-1 cursor-col-resize hover:bg-[var(--color-accent)]" /> : null}
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3">
        {active ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-[var(--color-ink-dim)]">
            <span className="inline-block h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--color-accent)]" />
            {t("Agent is controlling this browser")}
          </span>
        ) : (
          <span className="min-w-0 flex-1 text-[12px] text-[var(--color-ink-dim)]">{t("Browser")}</span>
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
        <button type="button" className="cp-icon-btn shrink-0" title={t("Hide browser")} aria-label={t("Hide browser")} onClick={onClose}>
          <XIcon className="h-4 w-4" />
        </button>
      </div>
      <BrowserNavBar
        container={container}
        hasView={hasView}
        canBack={canBack}
        canFwd={canFwd}
        address={address}
        navUrl={navUrl}
        addressFocused={addressFocused}
        onAddressChange={setAddress}
        onNavigate={navigate}
      />
      <div ref={mountRef} className="flex min-h-0 flex-1 flex-col" />
    </aside>
  );
}

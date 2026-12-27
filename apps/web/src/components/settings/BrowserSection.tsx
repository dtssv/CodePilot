// Browser automation settings: enable → import sign-in state → link behavior
// → extensions, with engine knobs in an Advanced disclosure. Reads the daemon
// config on mount and writes patches through config/setBrowser; changes apply
// to sessions started after the write.

import { useCallback, useEffect, useState } from "react";
import type { Codepilot } from "../../state/useCodepilot.js";
import { t } from "../../i18n.js";
import { GeneralRow } from "./GeneralRow.js";

interface BrowserSnap {
  enabled: boolean;
  backend: "auto" | "playwright" | "desktop";
  headless: boolean;
  profile: "isolated" | "persistent";
  allowLocal: boolean;
  tunnel: boolean;
  openLinksIn: "system" | "browser";
  extensions: string[];
}

const DEFAULTS: BrowserSnap = {
  enabled: false,
  backend: "auto",
  headless: true,
  profile: "isolated",
  allowLocal: false,
  tunnel: true,
  openLinksIn: "browser",
  extensions: [],
};

interface ImportSource {
  id: string;
  name: string;
}

function BrowserImportBlock({
  sources,
  importing,
  importResult,
  runImport,
}: {
  sources: ImportSource[] | null;
  importing: string | null;
  importResult: string | null;
  runImport: (source: ImportSource) => Promise<void>;
}): React.ReactElement | null {
  if (!sources || sources.length === 0) return null;
  return (
    <div className="px-4 py-3">
      <div className="text-[13px] font-medium text-[var(--color-ink)]">{t("Import sign-in state")}</div>
      <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--color-ink-faint)]">
        {t("Imported cookies are encrypted at rest. macOS asks for keychain access once and requires Full Disk Access for the browser profile.")}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {sources.map((source) => (
          <button
            key={source.id}
            type="button"
            disabled={importing !== null}
            onClick={() => void runImport(source)}
            className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] px-3 py-1.5 text-[12px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
          >
            {importing === source.id ? t("Importing…") : t("Import from {name}").replace("{name}", source.name)}
          </button>
        ))}
      </div>
      {importResult ? <p className="mt-2 text-[12px] text-[var(--color-add)]">{importResult}</p> : null}
    </div>
  );
}

function BrowserExtensionsBlock({
  snap,
  busy,
  pickingExtension,
  patch,
  onPickExtension,
}: {
  snap: BrowserSnap;
  busy: boolean;
  pickingExtension: boolean;
  patch: (part: Partial<BrowserSnap>) => Promise<void>;
  onPickExtension: () => void;
}): React.ReactElement {
  return (
    <div className="px-4 py-3">
      <div className="text-[13px] font-medium text-[var(--color-ink)]">{t("Extensions")}</div>
      <p className="mt-0.5 text-[12px] leading-relaxed text-[var(--color-ink-faint)]">{t("Unpacked extensions loaded into the controlled browser")}</p>
      {snap.extensions.length > 0 ? (
        <ul className="mt-2 space-y-1">
          {snap.extensions.map((path) => (
            <li
              key={path}
              className="flex items-center justify-between gap-2 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] px-2.5 py-1.5"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--color-ink-muted)]" title={path}>
                {path}
              </span>
              <button
                type="button"
                disabled={busy}
                aria-label={t("Remove extension")}
                onClick={() =>
                  void patch({
                    extensions: snap.extensions.filter((e) => e !== path),
                  })
                }
                className="shrink-0 rounded-sm px-1.5 py-0.5 text-[12px] text-[var(--color-ink-faint)] transition-colors hover:bg-[var(--color-remove)]/10 hover:text-[var(--color-remove)] disabled:opacity-50"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        disabled={busy || pickingExtension || !snap.enabled}
        onClick={onPickExtension}
        className="mt-2 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] px-3 py-1.5 text-[12px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
      >
        {pickingExtension ? t("Choosing…") : t("Add extension folder…")}
      </button>
    </div>
  );
}

function BrowserAdvancedCard({
  snap,
  busy,
  sel,
  advancedOpen,
  onToggleAdvanced,
  patch,
}: {
  snap: BrowserSnap;
  busy: boolean;
  sel: string;
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  patch: (part: Partial<BrowserSnap>) => Promise<void>;
}): React.ReactElement {
  return (
    <div className="overflow-hidden rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
      <button
        type="button"
        onClick={onToggleAdvanced}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left text-[13px] font-medium text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-surface-hover)]"
      >
        <span>{t("Advanced")}</span>
        <span className="text-[11px] text-[var(--color-ink-faint)]">{advancedOpen ? "▾" : "▸"}</span>
      </button>
      {advancedOpen ? (
        <div className="divide-y divide-[var(--color-edge-subtle)] border-t border-[var(--color-edge-subtle)]">
          <GeneralRow title={t("Headless")} hint={t("Visible windows let you watch every action the agent or /browser commands take")}>
            <select
              className={sel}
              value={snap.headless ? "on" : "off"}
              disabled={busy || !snap.enabled}
              aria-label={t("Headless")}
              onChange={(e) => void patch({ headless: e.target.value === "on" })}
            >
              <option value="off">{t("Visible window")}</option>
              <option value="on">{t("Headless")}</option>
            </select>
          </GeneralRow>
          <GeneralRow title={t("Profile")} hint={t("Persistent reuses cookies and login state across sessions")}>
            <select
              className={sel}
              value={snap.profile}
              disabled={busy || !snap.enabled}
              aria-label={t("Profile")}
              onChange={(e) =>
                void patch({
                  profile: e.target.value as BrowserSnap["profile"],
                })
              }
            >
              <option value="isolated">{t("Isolated (throwaway)")}</option>
              <option value="persistent">{t("Persistent (keeps login state)")}</option>
            </select>
          </GeneralRow>
          <GeneralRow title={t("Allow local addresses")} hint={t("Permit navigation to loopback and LAN addresses")}>
            <select
              className={sel}
              value={snap.allowLocal ? "on" : "off"}
              disabled={busy || !snap.enabled}
              aria-label={t("Allow local addresses")}
              onChange={(e) => void patch({ allowLocal: e.target.value === "on" })}
            >
              <option value="off">{t("Off")}</option>
              <option value="on">{t("On")}</option>
            </select>
          </GeneralRow>
          <GeneralRow title={t("Network tunnel")} hint={t("Route browser egress through the daemon host network")}>
            <select
              className={sel}
              value={snap.tunnel ? "on" : "off"}
              disabled={busy || !snap.enabled}
              aria-label={t("Network tunnel")}
              onChange={(e) => void patch({ tunnel: e.target.value === "on" })}
            >
              <option value="on">{t("On")}</option>
              <option value="off">{t("Off")}</option>
            </select>
          </GeneralRow>
        </div>
      ) : null}
    </div>
  );
}

export function BrowserSection({ cp }: { cp: Codepilot }): React.ReactElement {
  const [snap, setSnap] = useState<BrowserSnap | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sources, setSources] = useState<ImportSource[] | null>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pickingExtension, setPickingExtension] = useState(false);

  useEffect(() => {
    let live = true;
    void cp.client.getConfig().then(
      (cfg) => {
        if (!live) return;
        const b = (cfg as { browser?: BrowserSnap }).browser;
        setSnap(b ? { ...DEFAULTS, ...b } : DEFAULTS);
      },
      (err: unknown) => {
        if (live) setError(err instanceof Error ? err.message : String(err));
      },
    );
    void cp.client.browserListImportSources().then(
      (res) => {
        if (live) setSources(res.sources);
      },
      () => {
        if (live) setSources([]);
      },
    );
    return () => {
      live = false;
    };
  }, [cp]);

  const patch = useCallback(
    async (part: Partial<BrowserSnap>) => {
      if (!snap) return;
      setBusy(true);
      setError(null);
      try {
        const res = await cp.client.configSetBrowser(part);
        const b = res.browser;
        setSnap({
          enabled: b.enabled,
          backend: b.backend as BrowserSnap["backend"],
          headless: b.headless,
          profile: b.profile as BrowserSnap["profile"],
          allowLocal: b.allowLocal,
          tunnel: b.tunnel,
          openLinksIn: (b.openLinksIn === "system" ? "system" : "browser") as BrowserSnap["openLinksIn"],
          extensions: Array.isArray(b.extensions) ? b.extensions : [],
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [cp, snap],
  );

  const runImport = useCallback(
    async (source: ImportSource) => {
      setImporting(source.id);
      setImportResult(null);
      setError(null);
      try {
        const res = await cp.client.browserImportLoginState(source.id);
        setImportResult(
          t("Imported {n} cookies from {source} — new browser sessions inherit them").replace("{n}", String(res.imported)).replace("{source}", res.source),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setImporting(null);
      }
    },
    [cp],
  );

  if (!snap) {
    return <div className="p-4 text-[12px] text-[var(--color-ink-faint)]">{error ?? t("Loading…")}</div>;
  }

  const sel = "cp-input cp-select py-1.5 text-[13px]";

  const pickExtension = (): void => {
    setPickingExtension(true);
    void cp.client
      .pickFolder()
      .then((res) => {
        if (res.path && !snap.extensions.includes(res.path)) {
          return patch({ extensions: [...snap.extensions, res.path] });
        }
        return undefined;
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setPickingExtension(false));
  };

  return (
    <div className="space-y-3">
      {error ? (
        <div className="rounded-sm border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {error}
        </div>
      ) : null}

      <div className="divide-y divide-[var(--color-edge-subtle)] overflow-hidden rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
        <GeneralRow title={t("Enable browser control")} hint={t("When off, the agent gets no browser tools at all")}>
          <select
            className={sel}
            value={snap.enabled ? "on" : "off"}
            disabled={busy}
            aria-label={t("Enable browser control")}
            onChange={(e) => void patch({ enabled: e.target.value === "on" })}
          >
            <option value="on">{t("On")}</option>
            <option value="off">{t("Off")}</option>
          </select>
        </GeneralRow>

        <BrowserImportBlock sources={sources} importing={importing} importResult={importResult} runImport={runImport} />

        <GeneralRow title={t("Open links in")} hint={t("Where transcript links open")}>
          <select
            className={sel}
            value={snap.openLinksIn}
            disabled={busy}
            aria-label={t("Open links in")}
            onChange={(e) =>
              void patch({
                openLinksIn: e.target.value as BrowserSnap["openLinksIn"],
              })
            }
          >
            <option value="browser">{t("In-app browser panel")}</option>
            <option value="system">{t("System browser")}</option>
          </select>
        </GeneralRow>

        <BrowserExtensionsBlock snap={snap} busy={busy} pickingExtension={pickingExtension} patch={patch} onPickExtension={pickExtension} />
      </div>

      <BrowserAdvancedCard snap={snap} busy={busy} sel={sel} advancedOpen={advancedOpen} onToggleAdvanced={() => setAdvancedOpen((v) => !v)} patch={patch} />

      <p className="px-1 text-[11px] leading-relaxed text-[var(--color-ink-faint)]">
        {t("Changes apply to sessions started after saving; restart the session (or the app) to pick them up everywhere.")}
      </p>
    </div>
  );
}

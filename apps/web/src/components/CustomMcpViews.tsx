import { t } from "../i18n.js";
import { safeExternalUrl } from "../state/safeUrl.js";
import { CAPS_PREVIEW, isRemoteMcp, type Caps, type CapsState, type InstalledMcp, type MarketLink, type OauthEntry } from "./useCustomMcpPanel.js";

export function McpPanelHeader({
  view,
  busy,
  onAdd,
  onBack,
}: {
  view: "list" | "add";
  busy: boolean;
  onAdd: () => void;
  onBack: () => void;
}): React.ReactElement {
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <h3 className="text-[13px] font-semibold text-[var(--color-ink)]">{t("MCP service manager")}</h3>
      </div>
      {view === "list" ? (
        <button type="button" className="cp-btn shrink-0 py-1.5 text-[12px]" disabled={busy} onClick={onAdd}>
          {t("+ Add MCP")}
        </button>
      ) : (
        <button type="button" className="cp-btn-ghost shrink-0 py-1.5 text-[12px]" disabled={busy} onClick={onBack}>
          {t("Back")}
        </button>
      )}
    </div>
  );
}

export function McpAddView({
  pasteJson,
  onPasteJsonChange,
  hub,
  busy,
  onCancel,
  onInstall,
}: {
  pasteJson: string;
  onPasteJsonChange: (value: string) => void;
  hub: MarketLink | undefined;
  busy: boolean;
  onCancel: () => void;
  onInstall: () => void;
}): React.ReactElement {
  return (
    <div className="space-y-2 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] p-3">
      <span className="cp-eyebrow">{t("Paste connector JSON")}</span>
      <textarea
        className="cp-input mt-0.5 min-h-48 w-full font-mono text-[12px]"
        value={pasteJson}
        onChange={(e) => onPasteJsonChange(e.target.value)}
        spellCheck={false}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        {hub && (
          <a
            href={safeExternalUrl(hub.url) ?? undefined}
            target="_blank"
            rel="noreferrer"
            className="text-[12px] text-[var(--color-ink-dim)] underline-offset-2 hover:underline"
            title={hub.description}
          >
            ↗ {hub.name}
          </a>
        )}
        <div className="ml-auto flex gap-2">
          <button type="button" className="cp-btn-ghost" disabled={busy} onClick={onCancel}>
            {t("Cancel")}
          </button>
          <button type="button" className="cp-btn" disabled={busy} onClick={onInstall}>
            {t("Install from JSON")}
          </button>
        </div>
      </div>
    </div>
  );
}

export function McpListView({
  query,
  onQueryChange,
  hub,
  markets,
  servers,
  enabledCount,
  filtered,
  expanded,
  capsByName,
  oauthByName,
  showAllTools,
  busy,
  capsFilter,
  onCapsFilterChange,
  onExpand,
  onLoadCaps,
  onStartOauth,
  onToggle,
  onRevealAllTools,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  hub: MarketLink | undefined;
  markets: MarketLink[];
  servers: InstalledMcp[];
  enabledCount: number;
  filtered: InstalledMcp[];
  expanded: string | null;
  capsByName: Record<string, CapsState>;
  oauthByName: Record<string, OauthEntry>;
  showAllTools: Record<string, boolean>;
  busy: boolean;
  capsFilter: string;
  onCapsFilterChange: (value: string) => void;
  onExpand: (name: string) => void;
  onLoadCaps: (name: string) => Promise<void>;
  onStartOauth: (name: string) => Promise<void>;
  onToggle: (name: string, enabled: boolean) => Promise<void>;
  onRevealAllTools: (name: string) => void;
}): React.ReactElement {
  return (
    <>
      <div className="flex gap-2">
        <input className="cp-input min-w-0 flex-1 text-[13px]" placeholder={t("Search MCP")} value={query} onChange={(e) => onQueryChange(e.target.value)} />
        {hub && (
          <a
            href={safeExternalUrl(hub.url) ?? undefined}
            target="_blank"
            rel="noreferrer"
            className="cp-btn-ghost shrink-0 whitespace-nowrap px-2.5 py-1.5 text-[12px]"
            title={hub.description}
          >
            ↗ {hub.name}
          </a>
        )}
      </div>

      {markets.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {markets.slice(1).map((m) => (
            <a
              key={m.id}
              href={safeExternalUrl(m.url) ?? undefined}
              target="_blank"
              rel="noreferrer"
              className="rounded-sm border border-[var(--color-edge-subtle)] px-2 py-1 text-[11px] text-[var(--color-ink-dim)] hover:border-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
            >
              {m.name} ↗
            </a>
          ))}
        </div>
      )}

      <div className="flex items-center justify-between text-[12px]">
        <span className="font-medium text-[var(--color-ink)]">
          {t("My MCPs")}({servers.length})
        </span>
        <span className="text-[var(--color-ink-faint)]">
          {enabledCount} {t("enabled")}
        </span>
      </div>

      <div className="space-y-1.5">
        {filtered.map((s) => (
          <McpServerRow
            key={s.name}
            server={s}
            open={expanded === s.name}
            caps={capsByName[s.name]}
            oauth={oauthByName[s.name]}
            capsFilter={capsFilter}
            showAll={showAllTools[s.name] === true}
            busy={busy}
            onExpand={onExpand}
            onLoadCaps={onLoadCaps}
            onStartOauth={onStartOauth}
            onToggle={onToggle}
            onCapsFilterChange={onCapsFilterChange}
            onShowAll={onRevealAllTools}
          />
        ))}
        {filtered.length === 0 && (
          <p className="py-6 text-center text-[12px] text-[var(--color-ink-faint)]">
            {servers.length === 0 ? t("No MCP installed yet. Click + Add MCP.") : t("No matching MCP.")}
          </p>
        )}
      </div>
    </>
  );
}

function McpServerRow({
  server,
  open,
  caps,
  oauth,
  capsFilter,
  showAll,
  busy,
  onExpand,
  onLoadCaps,
  onStartOauth,
  onToggle,
  onCapsFilterChange,
  onShowAll,
}: {
  server: InstalledMcp;
  open: boolean;
  caps: CapsState | undefined;
  oauth: OauthEntry | undefined;
  capsFilter: string;
  showAll: boolean;
  busy: boolean;
  onExpand: (name: string) => void;
  onLoadCaps: (name: string) => Promise<void>;
  onStartOauth: (name: string) => Promise<void>;
  onToggle: (name: string, enabled: boolean) => Promise<void>;
  onCapsFilterChange: (value: string) => void;
  onShowAll: (name: string) => void;
}): React.ReactElement {
  const initial = (server.name[0] ?? "M").toUpperCase();
  const capObj = caps && caps !== "loading" && caps !== "idle" ? caps : null;
  const filterQ = capsFilter.trim().toLowerCase();
  const toolsFiltered =
    capObj?.tools.filter((tool) => !filterQ || tool.name.toLowerCase().includes(filterQ) || tool.description.toLowerCase().includes(filterQ)) ?? [];
  const toolsShown = showAll ? toolsFiltered : toolsFiltered.slice(0, CAPS_PREVIEW);
  return (
    <div className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
      <button type="button" className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left" onClick={() => onExpand(server.name)}>
        <span className="text-[11px] text-[var(--color-ink-faint)]">{open ? "▾" : "▸"}</span>
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-[var(--color-accent)] text-[13px] font-semibold text-white">
          {initial}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${server.enabled ? "bg-[var(--color-add)]" : "bg-[var(--color-ink-faint)]"}`} />
            <span className="truncate text-[13px] font-medium text-[var(--color-ink)]">{server.name}</span>
          </span>
          <span className="mt-0.5 block truncate font-mono text-[11px] text-[var(--color-ink-faint)]">{server.summary}</span>
        </span>
      </button>
      {open && (
        <McpServerDetails
          server={server}
          caps={caps}
          oauth={oauth}
          capObj={capObj}
          toolsFiltered={toolsFiltered}
          toolsShown={toolsShown}
          showAll={showAll}
          capsFilter={capsFilter}
          busy={busy}
          onLoadCaps={onLoadCaps}
          onStartOauth={onStartOauth}
          onToggle={onToggle}
          onCapsFilterChange={onCapsFilterChange}
          onShowAll={onShowAll}
        />
      )}
    </div>
  );
}

function McpServerDetails({
  server,
  caps,
  oauth,
  capObj,
  toolsFiltered,
  toolsShown,
  showAll,
  capsFilter,
  busy,
  onLoadCaps,
  onStartOauth,
  onToggle,
  onCapsFilterChange,
  onShowAll,
}: {
  server: InstalledMcp;
  caps: CapsState | undefined;
  oauth: OauthEntry | undefined;
  capObj: Caps | null;
  toolsFiltered: Caps["tools"];
  toolsShown: Caps["tools"];
  showAll: boolean;
  capsFilter: string;
  busy: boolean;
  onLoadCaps: (name: string) => Promise<void>;
  onStartOauth: (name: string) => Promise<void>;
  onToggle: (name: string, enabled: boolean) => Promise<void>;
  onCapsFilterChange: (value: string) => void;
  onShowAll: (name: string) => void;
}): React.ReactElement {
  const remote = isRemoteMcp(server);
  const filterQ = capsFilter.trim().toLowerCase();
  return (
    <div className="space-y-2 border-t border-[var(--color-edge-subtle)] px-3 py-2">
      <div className="flex flex-wrap justify-end gap-2">
        {remote && (
          <button
            type="button"
            className="cp-btn py-1 text-[11px]"
            disabled={busy || oauth?.state === "pending"}
            onClick={() => void onStartOauth(server.name)}
          >
            {oauth?.state === "pending" ? t("Waiting for authorization…") : t("Authorize")}
          </button>
        )}
        <button type="button" className="cp-btn-ghost py-1 text-[11px]" disabled={busy || caps === "loading"} onClick={() => void onLoadCaps(server.name)}>
          {t("Refresh capabilities")}
        </button>
        <button type="button" className="cp-btn-ghost py-1 text-[11px]" disabled={busy} onClick={() => void onToggle(server.name, !server.enabled)}>
          {server.enabled ? t("Disable") : t("Enable")}
        </button>
      </div>
      {oauth?.url && oauth.state === "pending" && (
        <p className="break-all text-[11px] text-[var(--color-ink-dim)]">
          <a href={safeExternalUrl(oauth.url) ?? undefined} target="_blank" rel="noreferrer" className="text-[var(--color-ink-dim)] underline">
            {t("Open authorisation")}
          </a>
        </p>
      )}
      {oauth?.state === "error" && oauth.error && <p className="text-[12px] text-[var(--color-remove)]">{oauth.error}</p>}
      {caps === "loading" && <p className="text-[12px] text-[var(--color-ink-faint)]">{t("Loading capabilities…")}</p>}
      {capObj && (
        <McpCapabilitiesView
          capObj={capObj}
          toolsFiltered={toolsFiltered}
          toolsShown={toolsShown}
          showAll={showAll}
          capsFilter={capsFilter}
          filterQ={filterQ}
          onCapsFilterChange={onCapsFilterChange}
          onShowAll={() => onShowAll(server.name)}
        />
      )}
    </div>
  );
}

function McpCapabilitiesView({
  capObj,
  toolsFiltered,
  toolsShown,
  showAll,
  capsFilter,
  filterQ,
  onCapsFilterChange,
  onShowAll,
}: {
  capObj: Caps;
  toolsFiltered: Caps["tools"];
  toolsShown: Caps["tools"];
  showAll: boolean;
  capsFilter: string;
  filterQ: string;
  onCapsFilterChange: (value: string) => void;
  onShowAll: () => void;
}): React.ReactElement {
  return (
    <div className="space-y-2 text-[12px]">
      {capObj.error && <p className="text-[var(--color-remove)]">{capObj.error}</p>}
      {capObj.needsAuth && <p className="text-[var(--color-warn)]">{t("This MCP needs authorization. Click Authorize, then refresh.")}</p>}
      {!capObj.error && (
        <p className="text-[var(--color-ink-faint)]">{capObj.connected ? t("Connected — tools / resources / prompts below.") : t("Not connected.")}</p>
      )}
      {(capObj.tools.length > CAPS_PREVIEW || capObj.tools.length > 8) && (
        <input
          className="cp-input w-full text-[12px]"
          placeholder={t("Filter tools…")}
          value={capsFilter}
          onChange={(e) => onCapsFilterChange(e.target.value)}
        />
      )}
      {toolsFiltered.length > 0 && (
        <div>
          <div className="mb-1 font-medium text-[var(--color-ink)]">
            {t("Tools")} ({toolsFiltered.length}
            {filterQ ? ` / ${capObj.tools.length}` : ""})
          </div>
          <ul className="max-h-40 space-y-1 overflow-auto">
            {toolsShown.map((tool) => (
              <li key={tool.name} className="rounded-sm bg-[var(--color-surface)] px-2 py-1.5">
                <div className="font-mono text-[12px] text-[var(--color-ink)]">{tool.name}</div>
                {tool.description && <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--color-ink-faint)]">{tool.description}</div>}
              </li>
            ))}
          </ul>
          {!showAll && toolsFiltered.length > CAPS_PREVIEW && (
            <button type="button" className="mt-1 text-[11px] text-[var(--color-ink-dim)]" onClick={onShowAll}>
              {t("Show all")} ({toolsFiltered.length})
            </button>
          )}
        </div>
      )}
      {capObj.resources.length > 0 && (
        <div>
          <div className="mb-1 font-medium text-[var(--color-ink)]">
            {t("Resources")} ({capObj.resources.length})
          </div>
          <ul className="max-h-28 space-y-1 overflow-auto font-mono text-[11px] text-[var(--color-ink-dim)]">
            {capObj.resources.slice(0, CAPS_PREVIEW).map((r) => (
              <li key={r.uri}>{r.name || r.uri}</li>
            ))}
          </ul>
        </div>
      )}
      {capObj.prompts.length > 0 && (
        <div>
          <div className="mb-1 font-medium text-[var(--color-ink)]">
            {t("Prompts")} ({capObj.prompts.length})
          </div>
          <ul className="max-h-28 space-y-1 overflow-auto font-mono text-[11px] text-[var(--color-ink-dim)]">
            {capObj.prompts.slice(0, CAPS_PREVIEW).map((p) => (
              <li key={p.name}>{p.name}</li>
            ))}
          </ul>
        </div>
      )}
      {!capObj.error && capObj.tools.length === 0 && capObj.resources.length === 0 && capObj.prompts.length === 0 && capObj.connected && (
        <p className="text-[var(--color-ink-faint)]">{t("No tools advertised.")}</p>
      )}
    </div>
  );
}

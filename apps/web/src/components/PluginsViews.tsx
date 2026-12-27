// biome-ignore-all lint/suspicious/noArrayIndexKey: positional report lines have no stable id; index preserves order
import type { PluginCapabilityReport } from "@codepilot/core";
import { t } from "../i18n.js";
import type { PluginUserConfigField } from "../protocol/clientPlugins.js";
import type { InstalledPlugin, MarketPlugin } from "./usePluginsPanel.js";

/** Render a plugin's capability / side-effect report as short consent lines. */
function CapabilityReportView({ report }: { report: PluginCapabilityReport }): React.ReactElement {
  const lines: string[] = [];
  if (report.tools.length > 0) {
    lines.push(`${t("Registers tools")}: ${report.tools.join(", ")}${report.toolsPartial ? ` (${t("names may be incomplete")})` : ""}`);
  } else if (report.toolsPartial) {
    lines.push(t("Registers custom tools (names may be incomplete)"));
  }
  if (report.hasRuntime) {
    lines.push(
      report.runtimeIsolation === "in-process"
        ? t("Replaces the agent loop (runtime, in-process — no worker sandbox)")
        : t("Replaces the agent loop (runtime, isolated worker)"),
    );
  }
  if (report.mcpServers.length > 0) {
    lines.push(`${t("Adds MCP servers")}: ${report.mcpServers.join(", ")}`);
  }
  if (report.hooks.length > 0) lines.push(`${t("Hooks")}: ${report.hooks.join(", ")}`);
  const res: string[] = [];
  if (report.resources.skills > 0) res.push(`${report.resources.skills} ${t("skills")}`);
  if (report.resources.agents > 0) res.push(`${report.resources.agents} ${t("agents")}`);
  if (report.resources.commands > 0) res.push(`${report.resources.commands} ${t("commands")}`);
  if (res.length > 0) lines.push(res.join(" · "));
  if (report.sideEffects.length > 0) {
    lines.push(`${t("Side effects")}: ${report.sideEffects.join(" / ")}`);
  }
  return (
    <div className="space-y-1">
      {report.sideEffectFree ? (
        <p className="text-[11px] font-medium text-[var(--color-add)]">✓ {t("No side effects (skills only)")}</p>
      ) : (
        <ul className="list-disc space-y-0.5 pl-4 text-[11px] leading-4 text-[var(--color-ink-dim)]">
          {lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Schema-driven settings form for one plugin's declared userConfig. Values
 * write through on commit (blur for text/number inputs, change for boolean /
 * select); the initial value of each field is the resolved value reported by
 * the server, so manifest defaults already appear pre-filled.
 */
function PluginUserConfigForm({
  plugin,
  schema,
  values,
  disabled,
  onWrite,
  onReset,
}: {
  plugin: string;
  schema: Record<string, PluginUserConfigField>;
  values: Record<string, string | number | boolean>;
  disabled: boolean;
  onWrite: (key: string, value: string | number | boolean) => void;
  onReset: (key: string) => void;
}): React.ReactElement {
  const keys = Object.keys(schema).sort();
  return (
    <div className="mt-2 space-y-2 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] px-2.5 py-2" data-plugin-config={plugin}>
      {keys.map((key) => {
        const field = schema[key];
        const current = values[key];
        const label = field.title ?? key;
        return (
          <div key={key} className="flex items-start gap-2">
            <span className="min-w-0 flex-1">
              <span className="block text-[12px] font-medium text-[var(--color-ink)]">{label}</span>
              {field.description && <span className="block text-[11px] leading-3.5 text-[var(--color-ink-faint)]">{field.description}</span>}
            </span>
            <span className="flex shrink-0 items-center gap-1.5">
              {field.type === "boolean" ? (
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                  disabled={disabled}
                  checked={current === true}
                  onChange={(e) => onWrite(key, e.target.checked)}
                />
              ) : field.type === "string" && field.options && field.options.length > 0 ? (
                <select
                  className="cp-input py-0.5 text-[12px]"
                  disabled={disabled}
                  value={typeof current === "string" ? current : ""}
                  onChange={(e) => onWrite(key, e.target.value)}
                >
                  {!field.options.includes(typeof current === "string" ? current : "") && <option value="">{t("(unset)")}</option>}
                  {field.options.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              ) : field.type === "number" ? (
                <input
                  type="number"
                  className="cp-input w-24 py-0.5 text-right text-[12px]"
                  disabled={disabled}
                  defaultValue={typeof current === "number" ? current : ""}
                  onBlur={(e) => {
                    const raw = e.target.value.trim();
                    if (raw === "") return;
                    const num = Number(raw);
                    if (!Number.isNaN(num) && num !== current) onWrite(key, num);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                  }}
                />
              ) : (
                <input
                  type="text"
                  className="cp-input w-44 py-0.5 text-[12px]"
                  disabled={disabled}
                  defaultValue={typeof current === "string" ? current : ""}
                  spellCheck={false}
                  onBlur={(e) => {
                    if (e.target.value !== current) onWrite(key, e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                  }}
                />
              )}
              <button
                type="button"
                className="cp-btn-ghost px-1 py-0.5 text-[11px]"
                disabled={disabled}
                title={t("Reset to the declared default")}
                onClick={() => onReset(key)}
              >
                {t("Reset")}
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}

export function PluginsPanelHeader({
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
        <h3 className="text-[13px] font-semibold text-[var(--color-ink)]">{t("Plugin manager")}</h3>
      </div>
      {view === "list" ? (
        <button type="button" className="cp-btn shrink-0 py-1.5 text-[12px]" disabled={busy} onClick={onAdd}>
          {t("+ Install from URL")}
        </button>
      ) : (
        <button type="button" className="cp-btn-ghost shrink-0 py-1.5 text-[12px]" disabled={busy} onClick={onBack}>
          {t("Back")}
        </button>
      )}
    </div>
  );
}

export function PluginAddView({
  sourceInput,
  onSourceChange,
  confirming,
  inspecting,
  report,
  reportError,
  busy,
  onCancel,
  onInspect,
  onInstall,
}: {
  sourceInput: string;
  onSourceChange: (value: string) => void;
  confirming: string | null;
  inspecting: string | null;
  report: PluginCapabilityReport | null;
  reportError: string | undefined;
  busy: boolean;
  onCancel: () => void;
  onInspect: () => void;
  onInstall: () => void;
}): React.ReactElement {
  return (
    <div className="space-y-2 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] p-3">
      <span className="cp-eyebrow">{t("Install from a git URL or local path")}</span>
      <input
        className="cp-input mt-0.5 w-full font-mono text-[12px]"
        placeholder="https://github.com/acme/my-plugin.git"
        value={sourceInput}
        onChange={(e) => onSourceChange(e.target.value)}
        spellCheck={false}
      />
      {confirming === "__url__" && (
        <div className="space-y-2 rounded-sm border border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 px-2.5 py-2">
          {inspecting === sourceInput.trim() ? (
            <p className="text-[11px] text-[var(--color-ink-faint)]">{t("Inspecting")}…</p>
          ) : reportError ? (
            <p className="text-[11px] text-[var(--color-remove)]">{reportError}</p>
          ) : report ? (
            <>
              <p className="text-[11px] font-medium text-[var(--color-ink)]">
                {report.displayName ?? report.name} v{report.version}
              </p>
              <CapabilityReportView report={report} />
            </>
          ) : null}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="cp-btn-ghost" disabled={busy} onClick={onCancel}>
          {t("Cancel")}
        </button>
        {confirming === "__url__" && report ? (
          <button type="button" className="cp-btn" disabled={busy} onClick={onInstall}>
            {busy ? `${t("Installing")}…` : t("Confirm install")}
          </button>
        ) : (
          <button type="button" className="cp-btn" disabled={busy || !sourceInput.trim() || inspecting === sourceInput.trim()} onClick={onInspect}>
            {inspecting === sourceInput.trim() ? `${t("Inspecting")}…` : t("Inspect")}
          </button>
        )}
      </div>
    </div>
  );
}

export function PluginListView({
  query,
  onQueryChange,
  tab,
  onTabChange,
  installed,
  market,
  describe,
  installedNames,
  filteredInstalled,
  filteredMarket,
  busy,
  configOpen,
  onToggleConfig,
  onTrust,
  onUninstall,
  onWriteConfig,
  confirming,
  inspecting,
  report,
  reportError,
  onDismissConfirm,
  onCancelConfirm,
  onInspect,
  onInstall,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  tab: "installed" | "market";
  onTabChange: (tab: "installed" | "market") => void;
  installed: InstalledPlugin[];
  market: MarketPlugin[];
  describe: Record<string, string>;
  installedNames: Set<string>;
  filteredInstalled: InstalledPlugin[];
  filteredMarket: MarketPlugin[];
  busy: boolean;
  configOpen: string | null;
  onToggleConfig: (name: string) => void;
  onTrust: (name: string) => Promise<void>;
  onUninstall: (name: string) => Promise<void>;
  onWriteConfig: (plugin: string, key: string, value: string | number | boolean | null) => Promise<void>;
  confirming: string | null;
  inspecting: string | null;
  report: PluginCapabilityReport | null;
  reportError: string | undefined;
  onDismissConfirm: () => void;
  onCancelConfirm: () => void;
  onInspect: (source: string, key: string) => Promise<void>;
  onInstall: (source: string) => Promise<void>;
}): React.ReactElement {
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="cp-input min-w-0 flex-1 text-[13px]"
          placeholder={t("Search plugins…")}
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
        />
        {(
          [
            ["installed", t("Installed"), installed.length],
            ["market", t("Marketplace"), market.length],
          ] as const
        ).map(([id, label, count]) => (
          <button key={id} type="button" className={tab === id ? "cp-btn py-1 text-[11px]" : "cp-btn-ghost py-1 text-[11px]"} onClick={() => onTabChange(id)}>
            {label} ({count})
          </button>
        ))}
      </div>

      {tab === "installed" ? (
        <InstalledPluginList
          installed={installed}
          filteredInstalled={filteredInstalled}
          busy={busy}
          configOpen={configOpen}
          onToggleConfig={onToggleConfig}
          onTrust={onTrust}
          onUninstall={onUninstall}
          onWriteConfig={onWriteConfig}
        />
      ) : (
        <MarketPluginList
          market={market}
          filteredMarket={filteredMarket}
          installedNames={installedNames}
          describe={describe}
          busy={busy}
          confirming={confirming}
          inspecting={inspecting}
          report={report}
          reportError={reportError}
          onDismissConfirm={onDismissConfirm}
          onCancelConfirm={onCancelConfirm}
          onInspect={onInspect}
          onInstall={onInstall}
        />
      )}
    </>
  );
}

function InstalledPluginList({
  installed,
  filteredInstalled,
  busy,
  configOpen,
  onToggleConfig,
  onTrust,
  onUninstall,
  onWriteConfig,
}: {
  installed: InstalledPlugin[];
  filteredInstalled: InstalledPlugin[];
  busy: boolean;
  configOpen: string | null;
  onToggleConfig: (name: string) => void;
  onTrust: (name: string) => Promise<void>;
  onUninstall: (name: string) => Promise<void>;
  onWriteConfig: (plugin: string, key: string, value: string | number | boolean | null) => Promise<void>;
}): React.ReactElement {
  return (
    <div className="space-y-1.5">
      {filteredInstalled.map((p) => (
        <InstalledPluginRow
          key={p.name}
          plugin={p}
          busy={busy}
          configOpen={configOpen === p.name}
          onToggleConfig={onToggleConfig}
          onTrust={onTrust}
          onUninstall={onUninstall}
          onWriteConfig={onWriteConfig}
        />
      ))}
      {filteredInstalled.length === 0 && (
        <p className="py-6 text-center text-[12px] text-[var(--color-ink-faint)]">
          {installed.length === 0 ? t("No plugins installed.") : t("No matching plugins.")}
        </p>
      )}
    </div>
  );
}

function InstalledPluginRow({
  plugin,
  busy,
  configOpen,
  onToggleConfig,
  onTrust,
  onUninstall,
  onWriteConfig,
}: {
  plugin: InstalledPlugin;
  busy: boolean;
  configOpen: boolean;
  onToggleConfig: (name: string) => void;
  onTrust: (name: string) => Promise<void>;
  onUninstall: (name: string) => Promise<void>;
  onWriteConfig: (plugin: string, key: string, value: string | number | boolean | null) => Promise<void>;
}): React.ReactElement {
  const hasConfig = plugin.userConfig && Object.keys(plugin.userConfig).length > 0;
  return (
    <div className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-3 py-2.5">
      <div className="flex items-center gap-2.5">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${plugin.enabled ? "bg-[var(--color-add)]" : "bg-[var(--color-ink-faint)]"}`} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5">
            <span className="truncate text-[13px] font-medium text-[var(--color-ink)]">{plugin.name}</span>
            {plugin.version && <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">v{plugin.version}</span>}
          </span>
          <span className="mt-0.5 block truncate text-[11px] text-[var(--color-ink-faint)]">
            {plugin.trusted === false ? t("Hooks / MCP / runtime disabled until you approve this plugin.") : plugin.description}
          </span>
        </span>
        {hasConfig && (
          <button type="button" className="cp-btn-ghost shrink-0 py-1 text-[11px]" onClick={() => onToggleConfig(plugin.name)}>
            {t("Configure")}
          </button>
        )}
        {plugin.trusted === false && (
          <button type="button" className="cp-btn-ghost shrink-0 py-1 text-[11px]" disabled={busy} onClick={() => void onTrust(plugin.name)}>
            {t("Approve")}
          </button>
        )}
        <button type="button" className="cp-btn-ghost shrink-0 py-1 text-[11px]" disabled={busy} onClick={() => void onUninstall(plugin.name)}>
          {t("Uninstall")}
        </button>
      </div>
      {hasConfig && configOpen && (
        <PluginUserConfigForm
          plugin={plugin.name}
          schema={plugin.userConfig ?? {}}
          values={plugin.userConfigValues ?? {}}
          disabled={busy}
          onWrite={(key, value) => void onWriteConfig(plugin.name, key, value)}
          onReset={(key) => void onWriteConfig(plugin.name, key, null)}
        />
      )}
    </div>
  );
}

function MarketPluginList({
  market,
  filteredMarket,
  installedNames,
  describe,
  busy,
  confirming,
  inspecting,
  report,
  reportError,
  onDismissConfirm,
  onCancelConfirm,
  onInspect,
  onInstall,
}: {
  market: MarketPlugin[];
  filteredMarket: MarketPlugin[];
  installedNames: Set<string>;
  describe: Record<string, string>;
  busy: boolean;
  confirming: string | null;
  inspecting: string | null;
  report: PluginCapabilityReport | null;
  reportError: string | undefined;
  onDismissConfirm: () => void;
  onCancelConfirm: () => void;
  onInspect: (source: string, key: string) => Promise<void>;
  onInstall: (source: string) => Promise<void>;
}): React.ReactElement {
  return (
    <div className="space-y-1.5">
      {filteredMarket.map((p) => (
        <MarketPluginRow
          key={p.name}
          plugin={p}
          already={installedNames.has(p.name)}
          describe={describe}
          busy={busy}
          isConfirming={confirming === p.name}
          inspecting={inspecting}
          report={report}
          reportError={reportError}
          onDismissConfirm={onDismissConfirm}
          onCancelConfirm={onCancelConfirm}
          onInspect={onInspect}
          onInstall={onInstall}
        />
      ))}
      {filteredMarket.length === 0 && (
        <p className="py-6 text-center text-[12px] text-[var(--color-ink-faint)]">
          {market.length === 0 ? t("No marketplace entries available.") : t("No matching plugins.")}
        </p>
      )}
    </div>
  );
}

function MarketPluginRow({
  plugin,
  already,
  describe,
  busy,
  isConfirming,
  inspecting,
  report,
  reportError,
  onDismissConfirm,
  onCancelConfirm,
  onInspect,
  onInstall,
}: {
  plugin: MarketPlugin;
  already: boolean;
  describe: Record<string, string>;
  busy: boolean;
  isConfirming: boolean;
  inspecting: string | null;
  report: PluginCapabilityReport | null;
  reportError: string | undefined;
  onDismissConfirm: () => void;
  onCancelConfirm: () => void;
  onInspect: (source: string, key: string) => Promise<void>;
  onInstall: (source: string) => Promise<void>;
}): React.ReactElement {
  return (
    <div className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-3 py-2.5">
      <div className="flex items-start gap-2.5">
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-1.5">
            <span className="truncate text-[13px] font-medium text-[var(--color-ink)]">{plugin.name}</span>
            {plugin.version && <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">v{plugin.version}</span>}
            {plugin.author && <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">· {plugin.author}</span>}
            {already && (
              <span className="shrink-0 rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-ink)]">
                {t("Installed")}
              </span>
            )}
          </span>
          <span className="mt-0.5 block text-[12px] leading-4 text-[var(--color-ink-dim)]">{plugin.description}</span>
          {plugin.tags && plugin.tags.length > 0 && (
            <span className="mt-1 flex flex-wrap gap-1">
              {plugin.tags.map((tag) => (
                <span key={tag} className="rounded-sm bg-[var(--color-surface)] px-1.5 py-0.5 text-[11px] text-[var(--color-ink-faint)]">
                  {tag}
                </span>
              ))}
            </span>
          )}
        </span>
        {already ? (
          <span className="shrink-0 py-1 text-[11px] text-[var(--color-ink-faint)]">{t("Installed")}</span>
        ) : (
          <button
            type="button"
            className="cp-btn shrink-0 py-1 text-[11px]"
            disabled={busy}
            onClick={() => {
              if (isConfirming) onDismissConfirm();
              else void onInspect(plugin.source, plugin.name);
            }}
          >
            {t("Install")}
          </button>
        )}
      </div>
      {isConfirming && !already && (
        <div className="mt-2 space-y-2 rounded-sm border border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 px-2.5 py-2">
          <p className="text-[11px] leading-4 text-[var(--color-ink-dim)]">{describe[plugin.name] ?? `${t("Installs from")}: ${plugin.source}`}</p>
          {inspecting === plugin.source ? (
            <p className="text-[11px] text-[var(--color-ink-faint)]">{t("Inspecting")}…</p>
          ) : reportError ? (
            <p className="text-[11px] text-[var(--color-remove)]">{reportError}</p>
          ) : report ? (
            <CapabilityReportView report={report} />
          ) : null}
          <div className="flex justify-end gap-2">
            <button type="button" className="cp-btn-ghost py-1 text-[11px]" disabled={busy} onClick={onCancelConfirm}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="cp-btn py-1 text-[11px]"
              disabled={busy || inspecting === plugin.source}
              onClick={() => void onInstall(plugin.source)}
            >
              {busy ? `${t("Installing")}…` : t("Confirm install")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Plugin manager — standalone settings section. Browse the GitHub-hosted
 * marketplace (or install from a git URL / local path), confirm the install
 * source first (trust gate), list/uninstall installed plugins. Installing runs
 * plugin code (hooks / MCP / runtime), so every install shows the source and
 * asks for confirmation.
 */
import type { Codepilot } from "../state/useCodepilot.js";
import { PluginAddView, PluginListView, PluginsPanelHeader } from "./PluginsViews.js";
import { usePluginsPanel } from "./usePluginsPanel.js";

export function PluginsPanel({ cp }: { cp: Codepilot }): React.ReactElement {
  const p = usePluginsPanel(cp);
  const { view, busy, error, notice } = p;

  return (
    <div className="space-y-3">
      <PluginsPanelHeader
        view={view}
        busy={busy}
        onAdd={() => {
          p.setView("add");
          p.setError(undefined);
          p.setNotice(undefined);
        }}
        onBack={() => {
          p.setView("list");
          p.setError(undefined);
        }}
      />

      {error && (
        <div className="rounded-sm border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-3 py-2 text-[12px] text-[var(--color-ink)]">
          {notice}
        </div>
      )}

      {view === "add" ? (
        <PluginAddView
          sourceInput={p.sourceInput}
          onSourceChange={(value) => {
            p.setSourceInput(value);
            // Any edit invalidates the cached report.
            if (p.confirming === "__url__") {
              p.setConfirming(null);
              p.setReport(null);
              p.setReportError(undefined);
            }
          }}
          confirming={p.confirming}
          inspecting={p.inspecting}
          report={p.report}
          reportError={p.reportError}
          busy={busy}
          onCancel={() => p.setView("list")}
          onInspect={() => void p.doInspect(p.sourceInput.trim(), "__url__")}
          onInstall={() => void p.doInstall(p.sourceInput.trim())}
        />
      ) : (
        <PluginListView
          query={p.query}
          onQueryChange={p.setQuery}
          tab={p.tab}
          onTabChange={(id) => {
            p.setTab(id);
            p.setConfirming(null);
            p.setReport(null);
            p.setReportError(undefined);
          }}
          installed={p.installed}
          market={p.market}
          describe={p.describe}
          installedNames={p.installedNames}
          filteredInstalled={p.filteredInstalled}
          filteredMarket={p.filteredMarket}
          busy={busy}
          configOpen={p.configOpen}
          onToggleConfig={(name) => p.setConfigOpen(p.configOpen === name ? null : name)}
          onTrust={p.doTrust}
          onUninstall={p.doUninstall}
          onWriteConfig={p.doWriteConfig}
          confirming={p.confirming}
          inspecting={p.inspecting}
          report={p.report}
          reportError={p.reportError}
          onDismissConfirm={() => p.setConfirming(null)}
          onCancelConfirm={() => {
            p.setConfirming(null);
            p.setReport(null);
            p.setReportError(undefined);
          }}
          onInspect={p.doInspect}
          onInstall={p.doInstall}
        />
      )}
    </div>
  );
}

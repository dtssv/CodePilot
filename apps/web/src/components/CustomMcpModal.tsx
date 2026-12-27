/**
 * Custom MCP manager — standalone settings section (list + add JSON view + capabilities).
 */
import type { Codepilot } from "../state/useCodepilot.js";
import { McpAddView, McpListView, McpPanelHeader } from "./CustomMcpViews.js";
import { useCustomMcpPanel } from "./useCustomMcpPanel.js";

export function CustomMcpPanel({ cp }: { cp: Codepilot }): React.ReactElement {
  const mcp = useCustomMcpPanel(cp);
  const { view, busy, error, notice } = mcp;

  return (
    <div className="space-y-3">
      <McpPanelHeader
        view={view}
        busy={busy}
        onAdd={() => {
          mcp.setView("add");
          mcp.setError(undefined);
          mcp.setNotice(undefined);
        }}
        onBack={() => {
          mcp.setView("list");
          mcp.setError(undefined);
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
        <McpAddView
          pasteJson={mcp.pasteJson}
          onPasteJsonChange={mcp.setPasteJson}
          hub={mcp.hub}
          busy={busy}
          onCancel={() => mcp.setView("list")}
          onInstall={() => void mcp.installPaste()}
        />
      ) : (
        <McpListView
          query={mcp.query}
          onQueryChange={mcp.setQuery}
          hub={mcp.hub}
          markets={mcp.markets}
          servers={mcp.servers}
          enabledCount={mcp.enabledCount}
          filtered={mcp.filtered}
          expanded={mcp.expanded}
          capsByName={mcp.capsByName}
          oauthByName={mcp.oauthByName}
          showAllTools={mcp.showAllTools}
          busy={busy}
          capsFilter={mcp.capsFilter}
          onCapsFilterChange={mcp.setCapsFilter}
          onExpand={mcp.expand}
          onLoadCaps={mcp.loadCaps}
          onStartOauth={mcp.startOauth}
          onToggle={mcp.toggle}
          onRevealAllTools={mcp.revealAllTools}
        />
      )}
    </div>
  );
}

// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { useEffect, useState } from "react";
import type { CodepilotClient } from "../protocol/client.js";
import type { Row } from "../state/rows.js";
import { useWorkspacePanel } from "./useWorkspacePanel.js";
import { WorkspaceFileArea, WorkspaceGitBar, WorkspacePanelHeader, WorkspaceSearchArea, WorkspaceTerminalDock } from "./WorkspacePanelParts.js";

/** Track the active light/dark palette from the <html data-theme> attribute. */
function useIsDark(): boolean {
  const [dark, setDark] = useState(() => (typeof document === "undefined" ? true : document.documentElement.dataset.theme !== "light"));
  useEffect(() => {
    const el = document.documentElement;
    const update = (): void => setDark(el.dataset.theme !== "light");
    update();
    const obs = new MutationObserver(update);
    obs.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

export function WorkspacePanel({
  client,
  cwd,
  connected,
  rows = [],
  maximized = false,
  onToggleMaximize,
  onClose,
  onHandoff,
}: {
  client: CodepilotClient;
  cwd: string;
  connected: boolean;
  rows?: Row[];
  maximized?: boolean;
  onToggleMaximize?: () => void;
  onClose?: () => void;
  onHandoff?: ((prompt: string) => void) | undefined;
}): React.ReactElement {
  const dark = useIsDark();
  const {
    path,
    entries,
    selected,
    showDiff,
    setShowDiff,
    error,
    setError,
    dirty,
    saving,
    externalChanged,
    watchError,
    load,
    openFile,
    saveSelected,
    closeSelected,
    changeContent,
    git,
    gitDiff,
    diffController,
    loadGit,
    openGitDiff,
    toggleStaged,
    terminalOpen,
    setTerminalOpen,
    terminalTab,
    setTerminalTab,
    bashRuns,
    openParent,
    openEntry,
  } = useWorkspacePanel(client, cwd, connected, rows);
  return (
    <aside
      className={`flex ${maximized ? "flex-1" : "w-[min(42rem,52vw)] min-w-[22rem] shrink-0"} flex-col border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)]`}
    >
      <WorkspacePanelHeader
        path={path}
        maximized={maximized}
        onToggleMaximize={onToggleMaximize}
        terminalOpen={terminalOpen}
        onToggleTerminal={() => setTerminalOpen((v) => !v)}
        onLoad={() => void load()}
        onClose={onClose}
      />
      <WorkspaceGitBar git={git} onLoad={loadGit} onFileClick={openGitDiff} />
      <WorkspaceSearchArea client={client} path={path} cwd={cwd} error={error} watchError={watchError} onOpenFile={openFile} onError={setError} />
      {/* File tree + editor side by side */}
      <WorkspaceFileArea
        path={path}
        entries={entries}
        selected={selected}
        gitDiff={gitDiff}
        dirty={dirty}
        saving={saving}
        externalChanged={externalChanged}
        showDiff={showDiff}
        dark={dark}
        diffController={diffController}
        onParent={openParent}
        onEntryClick={openEntry}
        onOpenFile={openFile}
        onToggleStaged={toggleStaged}
        onSave={saveSelected}
        onCloseSelected={closeSelected}
        onToggleDiff={() => setShowDiff((v) => !v)}
        onChangeContent={changeContent}
        onAskAgent={onHandoff}
      />
      {terminalOpen && (
        <WorkspaceTerminalDock
          client={client}
          cwd={cwd}
          connected={connected}
          terminalTab={terminalTab}
          bashRuns={bashRuns}
          onTerminalTabChange={setTerminalTab}
          onClose={() => setTerminalOpen(false)}
        />
      )}
    </aside>
  );
}

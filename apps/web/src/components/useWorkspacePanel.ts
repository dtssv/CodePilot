import { useEffect, useMemo, useRef, useState } from "react";
import { acceptSave, changedExternally, type EditorFile } from "../state/workspaceEditor.js";
import { GitDiffController, type GitDiffState } from "../state/gitDiff.js";
import type { CodepilotClient } from "../protocol/client.js";
import type { Row } from "../state/rows.js";
import { t } from "../i18n.js";
import type { WorkspaceBashRun, WorkspaceEntry, WorkspaceGitSummary } from "./WorkspacePanelParts.js";

function useWorkspaceFiles(client: CodepilotClient, cwd: string, connected: boolean) {
  const [path, setPath] = useState(".");
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [selected, setSelected] = useState<EditorFile | null>(null);
  const readRevision = useRef(0);
  const [showDiff, setShowDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [externalChanged, setExternalChanged] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);

  const openFile = async (file: string, line?: number) => {
    if (saving || (dirty && !window.confirm(t("Discard unsaved changes and reload?")))) return;
    const revision = ++readRevision.current;
    try {
      const result = await client.readWorkspace(file, cwd);
      if (revision !== readRevision.current) return;
      setSelected({
        ...result,
        original: result.content,
        originalHash: result.hash,
        ...(line !== undefined ? { line } : {}),
      });
      setDirty(false);
      setExternalChanged(false);
      setShowDiff(false);
      setError(null);
    } catch (err) {
      if (revision === readRevision.current) setError(String(err));
    }
  };
  const load = async (next = path) => {
    if (saving || (dirty && !window.confirm(t("Discard unsaved changes?")))) return;
    const revision = ++readRevision.current;
    try {
      const result = await client.listWorkspace(next, cwd);
      if (revision !== readRevision.current) return;
      setError(null);
      setEntries(result.entries);
      setPath(next);
      setSelected(null);
      setDirty(false);
    } catch (err) {
      if (revision === readRevision.current) setError(String(err));
    }
  };
  useEffect(
    () => () => {
      readRevision.current++;
    },
    [],
  );
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: load only on connection establish; load resets selection by design
  useEffect(() => {
    if (connected) void load();
  }, [connected]);
  // Server-pushed disk changes: refresh the visible listing and re-check the
  // open file immediately (the 3s poll below remains as a fallback when the
  // watcher itself errors — `error` in the notification).
  useEffect(() => {
    client.setWorkspaceChangedHandler((params) => {
      if (params.error) {
        setWatchError(params.error);
        return;
      }
      void client
        .listWorkspace(path, cwd)
        .then((r) => setEntries(r.entries))
        .catch(() => {});
      if (selected) {
        void client
          .workspaceStat(selected.path, cwd)
          .then((s) => {
            setExternalChanged(changedExternally(selected, s));
          })
          .catch(() => {});
      }
    });
    return () => client.setWorkspaceChangedHandler(null);
  }, [client, path, selected?.path, selected?.originalHash, selected, cwd]);
  useEffect(() => {
    if (!connected) return;
    let active = true;
    void client
      .watchWorkspace(".", cwd)
      .then(() => {
        if (active) setWatchError(null);
      })
      .catch(() => {
        if (active) setWatchError("watch unavailable — polling");
      });
    return () => {
      active = false;
    };
  }, [client, connected, cwd]);
  useEffect(() => {
    setDirty(false);
    setExternalChanged(false);
  }, []);
  useEffect(() => {
    // The server pushes changes while its recursive watcher is healthy; the
    // poll is only the fallback after that watcher reports an error.
    if (!selected || !connected || saving || !watchError) return;
    let active = true;
    let pending = false;
    const timer = window.setInterval(() => {
      if (pending) return;
      pending = true;
      void client
        .workspaceStat(selected.path, cwd)
        .then((s) => {
          if (active) setExternalChanged(changedExternally(selected, s));
        })
        .catch(() => {})
        .finally(() => {
          pending = false;
        });
    }, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [client, connected, saving, selected?.path, selected?.originalHash, selected, cwd, watchError]);

  const saveSelected = (): void => {
    if (!selected) return;
    if (!window.confirm(t("Save changes to this file?"))) return;
    readRevision.current++;
    setSaving(true);
    void client
      .writeWorkspace(selected.path, selected.content, selected.size, selected.originalHash, cwd)
      .then((r) => {
        setSelected(acceptSave(selected, r));
        setDirty(false);
        setExternalChanged(false);
      })
      .catch((err) => setError(String(err)))
      .finally(() => setSaving(false));
  };
  const closeSelected = (): void => {
    if (!selected) return;
    if (dirty && !window.confirm(t("Discard unsaved changes?"))) return;
    setSelected(null);
    setDirty(false);
    setShowDiff(false);
  };
  const changeContent = (next: string): void => {
    if (!selected) return;
    setSelected({ ...selected, content: next });
    setDirty(next !== selected.original);
  };

  return {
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
  };
}

function useWorkspaceGit(client: CodepilotClient, cwd: string, setError: (message: string) => void) {
  const [git, setGit] = useState<WorkspaceGitSummary | null>(null);
  const [gitDiff, setGitDiff] = useState<GitDiffState | null>(null);
  const [diffStaged, setDiffStaged] = useState(false);
  const diffController = useMemo(() => new GitDiffController((file, staged) => client.gitDiff(file, staged, cwd), setGitDiff), [client, cwd]);
  useEffect(() => {
    diffController.close();
    return () => diffController.invalidate();
  }, [diffController]);

  const loadGit = (): void => {
    void client
      .gitStatus(cwd)
      .then(setGit)
      .catch((err) => setError(String(err)));
  };
  const openGitDiff = (file: string): void => {
    void diffController.load(file, diffStaged);
  };
  const toggleStaged = (): void => {
    if (!gitDiff) return;
    const staged = !gitDiff.staged;
    setDiffStaged(staged);
    void diffController.load(gitDiff.path, staged);
  };

  return { git, gitDiff, diffController, loadGit, openGitDiff, toggleStaged };
}

export function useWorkspacePanel(client: CodepilotClient, cwd: string, connected: boolean, rows: Row[]) {
  const files = useWorkspaceFiles(client, cwd, connected);
  const git = useWorkspaceGit(client, cwd, files.setError);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalTab, setTerminalTab] = useState<"pty" | "bash">("pty");
  const bashRuns = useMemo<WorkspaceBashRun[]>(() => {
    return rows
      .filter((r): r is Extract<Row, { kind: "tool" }> => r.kind === "tool" && r.tool.name === "bash")
      .map((r) => {
        const input = r.tool.input as { command?: unknown } | null;
        const command = input && typeof input.command === "string" ? input.command : undefined;
        return {
          id: r.tool.id,
          command,
          result: r.tool.result,
          status: r.tool.status,
        };
      });
  }, [rows]);
  const parent = files.path === "." ? "." : files.path.split("/").slice(0, -1).join("/") || ".";
  const openParent = (): void => {
    void files.load(parent);
  };
  const openEntry = (entry: WorkspaceEntry): void => {
    if (entry.kind === "directory") void files.load(entry.path);
    else void files.openFile(entry.path);
  };

  return {
    ...files,
    ...git,
    terminalOpen,
    setTerminalOpen,
    terminalTab,
    setTerminalTab,
    bashRuns,
    openParent,
    openEntry,
  };
}

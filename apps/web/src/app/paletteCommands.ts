import type { PaletteCommand } from "../components/CommandPalette.js";
import { openFeature } from "../components/featureNav.js";
import { t } from "../i18n.js";
import { sameCwd } from "../prefs.js";
import { describeError } from "../protocol/client.js";
import { pickWorkspaceViaSystem, shortCwd } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";

type WebCp = LayoutProps["cp"];
type WebState = WebCp["state"];

export async function runCheckForUpdate(cp: WebCp, checkingUpdate: boolean, setCheckingUpdate: React.Dispatch<React.SetStateAction<boolean>>): Promise<void> {
  if (checkingUpdate) return;
  setCheckingUpdate(true);
  try {
    const { engine } = await cp.client.checkEngineUpdate();
    if (!engine.available) {
      cp.notify(`${t("You’re up to date")} (${engine.current})`);
    } else if (engine.canAutoApply) {
      const to = engine.latest ?? engine.tag ?? "";
      if (window.confirm(`${t("Update available")}: ${engine.current} → ${to}. ${t("Install now?")}`)) {
        const res = await cp.client.applyEngineUpdate();
        cp.notify(res.applied ? `${t("Updated to")} ${res.version}. ${t("Restart to use the new engine.")}` : res.message || t("Update could not be applied"));
      }
    } else {
      cp.notify(`${t("Update available")}: ${engine.latest ?? engine.tag ?? ""} — ${t("run `codepilot update`")}`);
    }
  } catch (err) {
    cp.notify(describeError(err));
  } finally {
    setCheckingUpdate(false);
  }
}

export async function openNewWorkspaceFor(cp: WebCp, canPickWorkspace: boolean): Promise<void> {
  if (!canPickWorkspace) return;
  const picked = await pickWorkspaceViaSystem(cp);
  if (picked) await cp.openWorkspace(picked);
}

export async function resumeSessionInWorkspace(cp: WebCp, id: string, cwd: string): Promise<void> {
  if (!sameCwd(cwd, cp.state.cwd)) await cp.openWorkspace(cwd, { holdTranscript: true });
  await cp.resumeSession(id);
}

interface PaletteCommandParams {
  state: WebState;
  cp: WebCp;
  connected: boolean;
  checkingUpdate: boolean;
  toggleTheme(): void;
  onSwitch(): void;
  checkForUpdate(): void;
  setShowWorkspace: React.Dispatch<React.SetStateAction<boolean>>;
  setWorkspaceMax: React.Dispatch<React.SetStateAction<boolean>>;
  setShowTrajectory: React.Dispatch<React.SetStateAction<boolean>>;
  setShowGit: React.Dispatch<React.SetStateAction<boolean>>;
  setBrowserUrl: React.Dispatch<React.SetStateAction<string | null>>;
  setShowSettings: React.Dispatch<React.SetStateAction<boolean>>;
}

export function buildPaletteCommands({
  state,
  cp,
  connected,
  checkingUpdate,
  toggleTheme,
  onSwitch,
  checkForUpdate,
  setShowWorkspace,
  setWorkspaceMax,
  setShowTrajectory,
  setShowGit,
  setBrowserUrl,
  setShowSettings,
}: PaletteCommandParams): PaletteCommand[] {
  // Build the ⌘K palette commands fresh each render (only the open palette
  // consumes them, so memoization is not worth the hook complexity). This is a
  // plain const — not a hook — so it may live after the early connect-screen
  // return above.
  const paletteCommands: PaletteCommand[] = [];
  {
    const cmds = paletteCommands;
    const act = (id: string, title: string, run: () => void, keywords?: string): void => {
      cmds.push({ id, title, group: t("Actions"), run, keywords });
    };
    act("new-chat", t("New chat / session"), () => {
      if (!state.cwd) {
        cp.notify(t("Select a workspace first, or open a new one."));
        return;
      }
      void cp.newSession();
    });
    if (state.cwd) {
      act("toggle-files", t("Toggle Files panel"), () => {
        setShowWorkspace((v) => !v);
        setWorkspaceMax(false);
        setShowTrajectory(false);
        setShowGit(false);
        setBrowserUrl(null);
      });
      act("toggle-git", t("Toggle Git panel"), () => {
        setShowGit((v) => !v);
        setShowWorkspace(false);
        setShowTrajectory(false);
        setBrowserUrl(null);
      });
    }
    if (state.sessionId) {
      act("toggle-trajectory", t("Toggle Trajectory panel"), () => {
        setShowTrajectory((v) => !v);
        setShowWorkspace(false);
        setShowGit(false);
        setBrowserUrl(null);
      });
    }
    act("settings", t("Settings"), () => setShowSettings(true));
    act("skills-connectors", t("Skills · Connectors"), () => openFeature("skills"), "mcp skills");
    act("schedule", t("Schedule"), () => openFeature("schedule"), "idle");
    act("memory", t("Memory"), () => openFeature("memory"), "remember");
    act("remote", t("Remote"), () => openFeature("remote"));
    act("toggle-theme", t("Toggle theme"), () => toggleTheme());
    act("agent-view", t("Switch to Agent view"), () => onSwitch());
    if (connected && !checkingUpdate) {
      act("check-updates", t("Check for updates"), () => void checkForUpdate());
    }
    for (const s of state.sessions) {
      if (s.id === state.sessionId) continue;
      cmds.push({
        id: `session-${s.id}`,
        title: s.title || s.id,
        hint: s.cwd ? shortCwd(s.cwd) : undefined,
        group: t("Resume session"),
        keywords: s.id,
        run: () => void resumeSessionInWorkspace(cp, s.id, s.cwd || state.cwd),
      });
    }
    for (const ws of cp.workspaces) {
      if (sameCwd(ws, state.cwd)) continue;
      cmds.push({
        id: `ws-${ws}`,
        title: shortCwd(ws),
        hint: ws,
        group: t("Open workspace"),
        run: () => void cp.openWorkspace(ws),
      });
    }
  }
  return paletteCommands;
}

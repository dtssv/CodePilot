import { useCallback, useEffect, useRef, useState } from "react";
import { openFeature } from "../components/featureNav.js";
import { dispatchSettingsNav } from "../components/settings/settingsNav.js";
import type { LayoutProps } from "./layoutTypes.js";
import { runCheckForUpdate } from "./paletteCommands.js";

type WebCp = LayoutProps["cp"];

function subscribeMenuCommandsEffect(
  setShowSettings: React.Dispatch<React.SetStateAction<boolean>>,
  checkUpdateRef: { current: () => void },
): (() => void) | undefined {
  const api = window.codepilotDesktop;
  if (!api?.onMenu) return;
  return api.onMenu((cmd) => {
    if (cmd === "check-updates") checkUpdateRef.current();
    else setShowSettings(true);
  });
}

function subscribeSettingsEventsEffect(
  setShowSettings: React.Dispatch<React.SetStateAction<boolean>>,
  setShowSidebar: React.Dispatch<React.SetStateAction<boolean>>,
): () => void {
  const open = (ev: Event): void => {
    const section = (ev as CustomEvent<{ section?: string }>).detail?.section;
    if (
      section === "connectors" ||
      section === "custom-mcp" ||
      section === "skills" ||
      section === "remote" ||
      section === "schedule" ||
      section === "memory"
    ) {
      openFeature(section);
      return;
    }
    setShowSettings(true);
    if (section) {
      requestAnimationFrame(() => dispatchSettingsNav(section));
    }
  };
  const openHistory = (): void => setShowSidebar(true);
  window.addEventListener("codepilot:open-settings", open);
  window.addEventListener("codepilot:open-history", openHistory);
  return () => {
    window.removeEventListener("codepilot:open-settings", open);
    window.removeEventListener("codepilot:open-history", openHistory);
  };
}

function subscribePaletteShortcutEffect(setShowPalette: React.Dispatch<React.SetStateAction<boolean>>): () => void {
  const onKey = (e: KeyboardEvent): void => {
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      setShowPalette((v) => !v);
    }
  };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

interface TranscriptFindState {
  showFind: boolean;
  setShowFind: React.Dispatch<React.SetStateAction<boolean>>;
  findKey: number;
  findRootRef: React.RefObject<HTMLDivElement>;
  openFind: () => void;
  findSearch: { query: string; caseSensitive: boolean } | undefined;
  onFindQuery(query: string, caseSensitive: boolean): void;
}

export function useTranscriptFind(): TranscriptFindState {
  const [showFind, setShowFind] = useState(false);
  /** Bumped on every ⌘F so a repeat press refocuses the field. */
  const [findKey, setFindKey] = useState(0);
  /** Transcript content searched by the ⌘F bar (not the scroll container, so
   * matches never include the composer or headers). */
  const findRootRef = useRef<HTMLDivElement>(null);
  const openFind = useCallback(() => {
    setShowFind(true);
    setFindKey((k) => k + 1);
  }, []);
  const [findSearch, setFindSearch] = useState<{ query: string; caseSensitive: boolean } | undefined>(undefined);
  const onFindQuery = useCallback((query: string, caseSensitive: boolean) => {
    setFindSearch(query === "" ? undefined : { query, caseSensitive });
  }, []);
  return {
    showFind,
    setShowFind,
    findKey,
    findRootRef,
    openFind,
    findSearch,
    onFindQuery,
  };
}

export function useWebShellEffects(
  cp: WebCp,
  checkingUpdate: boolean,
  setCheckingUpdate: React.Dispatch<React.SetStateAction<boolean>>,
  setShowSettings: React.Dispatch<React.SetStateAction<boolean>>,
  setShowSidebar: React.Dispatch<React.SetStateAction<boolean>>,
  setShowPalette: React.Dispatch<React.SetStateAction<boolean>>,
): () => Promise<void> {
  // Native menu commands: "settings" opens the panel; "check-updates" runs
  // the update check directly (via a ref so we see the latest handler).
  const setShowSettingsRef = useRef(setShowSettings);
  setShowSettingsRef.current = setShowSettings;
  const setShowSidebarRef = useRef(setShowSidebar);
  setShowSidebarRef.current = setShowSidebar;
  const setShowPaletteRef = useRef(setShowPalette);
  setShowPaletteRef.current = setShowPalette;
  const checkUpdateRef = useRef<() => void>(() => {});
  useEffect(() => subscribeMenuCommandsEffect((update) => setShowSettingsRef.current(update), checkUpdateRef), []);
  // The first-run guide (and any surface) can request the Settings panel via a
  // window event, so it doesn't need a direct handle to this layout's state.
  useEffect(
    () =>
      subscribeSettingsEventsEffect(
        (update) => setShowSettingsRef.current(update),
        (update) => setShowSidebarRef.current(update),
      ),
    [],
  );
  // Global ⌘K / Ctrl+K toggles the command palette. Registered before any
  // early return so the hook order stays stable.
  useEffect(() => subscribePaletteShortcutEffect((update) => setShowPaletteRef.current(update)), []);
  const checkForUpdate = (): Promise<void> => runCheckForUpdate(cp, checkingUpdate, setCheckingUpdate);
  checkUpdateRef.current = () => void checkForUpdate();
  return checkForUpdate;
}

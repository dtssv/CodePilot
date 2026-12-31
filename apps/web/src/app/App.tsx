import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DesktopTitleBar, Toast } from "../components/Chrome.js";
import { openFeature } from "../components/featureNav.js";
import type { PanelPosition } from "../components/settings/GeneralSection.js";
import { dispatchSettingsNav } from "../components/settings/settingsNav.js";
import { applyHostLocale, getLocale, hasSavedLocale, type Locale, setLocale, t, useLocale } from "../i18n.js";
import { applyFontScale, loadPrefs, sameCwd, saveEndpointPref, savePrefs, setEndpointPrefSink } from "../prefs.js";
import { HostBridge, type HostUiPrefs } from "../protocol/bridge.js";
import type { PendingPermission, PendingQuestion } from "../protocol/client.js";
import { describeError } from "../protocol/client.js";
import { mergeRefsIntoPrompt, newComposerRef } from "../state/composerRefs.js";
import {
  isWindowUnfocused,
  notifyPermissionPending,
  notifyQuestionPending,
  notifySessionWaiting,
  notifyTurnComplete,
  primeNotifications,
} from "../state/notifications.js";
import { parseReference } from "../state/paths.js";
import { type Codepilot, useCodepilot } from "../state/useCodepilot.js";
import {
  applyLayout,
  applyTheme,
  applyThemeName,
  detectSurface,
  detectSystemTheme,
  initialThemeName,
  initialThemePreference,
  type Layout,
  resolveTheme,
  type Surface,
  saveLayout,
  saveThemePreference,
  THEME_NAMES,
  type Theme,
  type ThemeName,
  type ThemePreference,
} from "../surface.js";
import { openResolvedPath } from "./helpers.js";
import type { LayoutProps } from "./layoutTypes.js";

// Only the active layout mounts; keep the other layouts and the first-run
// guide in separate chunks so the initial shell stays small.
const AgentLayout = lazy(() => import("./AgentLayout.js").then((m) => ({ default: m.AgentLayout })));
const EmbeddedLayout = lazy(() => import("./EmbeddedLayout.js").then((m) => ({ default: m.EmbeddedLayout })));
const WebLayout = lazy(() => import("./WebLayout.js").then((m) => ({ default: m.WebLayout })));
const OnboardingGuide = lazy(() => import("../components/OnboardingGuide.js").then((m) => ({ default: m.OnboardingGuide })));

declare global {
  interface Window {
    /** Preload API of the desktop (Electron) agent app. */
    codepilotDesktop?: {
      platform: string;
      requestWebviewLease?(partition: string): boolean;
      popupMenu?(id: "file" | "edit" | "view" | "help", x: number, y: number): Promise<void>;
      pickFolder(): Promise<string | null>;
      openPath(path: string): void;
      /** Current LAN-access preference (daemon bound to 0.0.0.0 for phone QR). */
      getLanAccess?(): Promise<boolean>;
      /** Toggle LAN access; the host restarts the shared daemon so the change
       * takes effect immediately. Resolves to the new value. */
      setLanAccess?(enabled: boolean): Promise<boolean>;
      /** Reflect running/waiting activity on the taskbar/dock icon. */
      setActivityState?(state: { running: boolean; waiting: boolean; description?: string }): void;
      /** Native OS notification (permission prompts in the background). */
      showNotification?(payload: { id: string; title: string; body: string; actions?: Array<{ id: string; text: string }> }): Promise<boolean>;
      /** Click/action events from a native notification. */
      onNotificationEvent?(handler: (event: { kind: "click" | "action"; id: string; actionId?: string }) => void): () => void;
      /** Live daemon endpoint, re-read when an automatic redial fails because
       * the daemon restarted with a fresh token. */
      getDaemonEndpoint?(): Promise<{ url: string; token?: string } | null>;
      /** Point the agent browser's isolated partition at the daemon's tunnel
       * proxy. The partition must carry the reserved prefix — the main process
       * refuses to re-proxy the application's own session. */
      configureBrowserTunnel?(config: { partition: string; proxyHost: string; proxyPort: number; token: string }): Promise<boolean>;
      onMenu?(handler: (cmd: "settings" | "check-updates") => void): () => void;
      /** Narrow CDP bridge for browser-host network capture — webview guests,
       * Network.* methods only. Absent outside the desktop app. */
      cdpAttach?(webcontentsId: number): Promise<boolean>;
      cdpCommand?(webcontentsId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
      /** Main-process webview screenshot; avoids sandboxed-renderer NativeImage.toPNG crashes. */
      browserCaptureGuest?(webcontentsId: number): Promise<{ pngBase64: string; width?: number; height?: number } | null>;
      onCdpEvent?(handler: (webcontentsId: number, method: string, params: unknown) => void): () => void;
      /** Download capture for the agent browser's partition — the main
       * process hooks will-download and returns completed-entry summaries. */
      browserUploadProbeFiles?(paths: string[]): Promise<boolean[]>;
      browserUploadStageFile?(name: string, bytesBase64: string): Promise<string | null>;
      browserReadFileBytes?(path: string): Promise<string | null>;
      browserDownloadsConfigure?(dir: string): Promise<boolean>;
      onBrowserDownloadEvent?(handler: (webcontentsId: number, entry: unknown) => void): () => void;
    };
    /** Registered by the desktop in-app browser panel to open http(s) links. */
    __codepilotOpenBrowser?: (url: string) => void;
  }
}

interface BootstrapParams {
  booted: { current: boolean };
  bridgeRef: { current: HostBridge | null };
  cp: Codepilot;
  cpRef: { current: Codepilot };
  surface: Surface;
  hostThemeRef: { current: Theme | undefined };
  themePreferenceRef: { current: ThemePreference };
  suppressHostPrefsEcho: { current: boolean };
  applySharedPrefs(prefs: HostUiPrefs | undefined): void;
  pushHostPrefs(prefs: HostUiPrefs): void;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  setTheme: React.Dispatch<React.SetStateAction<Theme>>;
}

function bootstrapConnectionEffect({
  booted,
  bridgeRef,
  cp,
  cpRef,
  surface,
  hostThemeRef,
  themePreferenceRef,
  suppressHostPrefsEcho,
  applySharedPrefs,
  pushHostPrefs,
  setDraft,
  setTheme,
}: BootstrapParams): (() => void) | undefined {
  if (booted.current) return;
  booted.current = true;
  const bridge = bridgeRef.current;
  if (bridge) {
    // host/init arrives during connect (in reply to `ready`). Capture cwd +
    // multi-root folders so we bind the IDE workspace after the socket is up.
    let hostCwd = "";
    let hostFolders: string[] = [];
    const clientName = surface.host === "idea" ? "codepilot-idea" : "codepilot-vscode";
    // Mirror last-used model into the extension host (shared by Settings + chat).
    setEndpointPrefSink((cwd, pref) => {
      if (suppressHostPrefsEcho.current) return;
      bridge.post({
        type: "prefs/set",
        prefs: { endpoint: { ...pref, cwd: cwd || undefined } },
      });
    });
    const applyHostWorkspace = async (cwd: string, folderList: string[]): Promise<void> => {
      const next = cwd.trim();
      const folders = folderList.map((f) => f.trim()).filter(Boolean);
      if (folders.length > 0) {
        cpRef.current.seedWorkspaces(folders, { replace: true });
      } else if (next) {
        cpRef.current.seedWorkspaces([next], { replace: true });
      }
      if (!next) return;
      // connectHost may already have set cwd — still restore sticky model.
      if (sameCwd(next, cpRef.current.state.cwd)) {
        if (!cpRef.current.state.model) await cpRef.current.applyPreferredModel(next);
        return;
      }
      await cpRef.current.openWorkspace(next);
    };
    bridge.on((msg) => {
      if (msg.type === "host/init") {
        if (msg.theme === "light" || msg.theme === "dark") {
          hostThemeRef.current = msg.theme;
        }
        // Shared prefs (incl. locale) first — dock switches remount the chat
        // webview with empty localStorage; restoring from host SoT must win
        // before falling back to the IDE chrome language.
        if (msg.prefs) applySharedPrefs(msg.prefs);
        else if (themePreferenceRef.current === "system" && msg.theme) {
          setTheme(detectSystemTheme(surface.host, msg.theme));
        }
        if (!hasSavedLocale()) applyHostLocale(msg.locale);
        // Publish this webview's saved locale into host globalState so a later
        // dock remount (new webview / empty localStorage) can restore it.
        if (hasSavedLocale()) pushHostPrefs({ locale: getLocale() });
        hostCwd = (msg.cwd || "").trim();
        hostFolders = Array.isArray(msg.folders) ? msg.folders : hostCwd ? [hostCwd] : [];
        if (cpRef.current.state.connection === "connected") {
          void applyHostWorkspace(hostCwd, hostFolders);
        }
      } else if (msg.type === "host/theme") {
        hostThemeRef.current = msg.theme;
        // Only track IDE chrome when this client chose "system".
        if (themePreferenceRef.current === "system") setTheme(msg.theme);
      } else if (msg.type === "host/prefs") {
        applySharedPrefs(msg.prefs);
        // Sibling webview updated last-used model — refresh picker if empty.
        if (msg.prefs.endpoint?.model && cpRef.current.state.connection === "connected") {
          const cwd = cpRef.current.state.cwd;
          if (cwd && !cpRef.current.state.model) void cpRef.current.applyPreferredModel(cwd);
        }
      } else if (msg.type === "host/openSettings") {
        // Always open the in-webview sheet in THIS panel. Do not reuse
        // `codepilot:open-settings` — in the chat sidebar that event asks the
        // host for a wide Settings panel, which would loop / never show the
        // sheet when this webview is already the Settings surface.
        // Capability sections open FeatureDialog; Settings keeps general/models/plugins.
        const section = msg.section;
        if (
          section === "connectors" ||
          section === "custom-mcp" ||
          section === "skills" ||
          section === "remote" ||
          section === "schedule" ||
          section === "memory" ||
          section === "invocations"
        ) {
          openFeature(section);
        } else if (section) {
          dispatchSettingsNav(section);
          window.dispatchEvent(new Event("codepilot:show-settings-sheet"));
        } else {
          window.dispatchEvent(new Event("codepilot:show-settings-sheet"));
        }
      } else if (msg.type === "host/prompt") {
        const refs = (msg.refs ?? [])
          .filter((r) => !!r.path)
          .map((r) =>
            newComposerRef({
              path: r.path,
              startLine: r.startLine,
              endLine: r.endLine,
            }),
          );
        const body = (msg.text ?? "").trim();
        if (msg.send) {
          const text = mergeRefsIntoPrompt(body, refs);
          if (text.trim()) void cpRef.current.send(text);
        } else {
          for (const r of refs) {
            window.dispatchEvent(
              new CustomEvent("codepilot:add-ref", {
                detail: {
                  path: r.path,
                  startLine: r.startLine,
                  endLine: r.endLine,
                },
              }),
            );
          }
          if (body) setDraft((d) => (d ? `${d}\n\n${body}` : body));
        }
      } else if (msg.type === "host/command") {
        const live = cpRef.current;
        // Match the sidebar Plus button: pin last-used model into a new session.
        if (msg.name === "new") void live.newSession();
        else if (msg.name === "cancel") void live.cancel();
        else if (msg.name === "mode") void live.setMode(msg.mode);
      }
    });
    void (async () => {
      await cp.connectHost(bridge, hostCwd, clientName);
      if (hostCwd || hostFolders.length) await applyHostWorkspace(hostCwd, hostFolders);
    })();
    return () => setEndpointPrefSink(undefined);
  }
  const prefs = loadPrefs();
  const afterConnect = async (p: Promise<void>): Promise<void> => {
    await p;
    // Restore last workspace after connect — never block the connect screen on
    // cwd. The desktop app intentionally opens with no workspace selected so the
    // user picks one explicitly (sessions are scoped per workspace).
    if (surface.desktop) return;
    const last = loadPrefs().cwd;
    if (last) await cpRef.current.openWorkspace(last);
  };
  if (surface.autoConnect) {
    // Persist the link's token immediately so a refresh mid-handshake still
    // reconnects, and so an older saved token is replaced by this serve's.
    const url = surface.autoConnect.url;
    const token = surface.autoConnect.token ?? "";
    savePrefs({
      url,
      token,
      cwd: prefs.cwd,
      workspaces: prefs.workspaces,
    });
    // Remote phone: show EXACTLY the grant-authorized workspaces. Replace
    // (not merge) so stale localStorage-cached workspaces from a prior local
    // session on this browser profile don't leak into the scoped remote view.
    if (surface.remote) cp.seedWorkspaces(surface.remoteCwds ?? [], { replace: true });
    else if (surface.remoteCwds?.length) cp.seedWorkspaces(surface.remoteCwds);
    void afterConnect(cp.connect({ url, token, cwd: surface.autoConnect.cwd || undefined }));
  } else if (prefs.url && prefs.token) {
    void afterConnect(cp.connect({ url: prefs.url, token: prefs.token }));
  }
  return undefined;
}

interface HostSharedPrefDeps {
  suppressHostPrefsEcho: { current: boolean };
  applyThemeChoice(preference: ThemePreference, hostTheme?: Theme): void;
  setThemeName: React.Dispatch<React.SetStateAction<ThemeName>>;
  setPanelPosition: React.Dispatch<React.SetStateAction<PanelPosition>>;
}

function applyHostSharedPrefs(prefs: HostUiPrefs | undefined, deps: HostSharedPrefDeps): void {
  if (!prefs) return;
  const { suppressHostPrefsEcho, applyThemeChoice, setThemeName, setPanelPosition } = deps;
  suppressHostPrefsEcho.current = true;
  try {
    if (prefs.theme === "light" || prefs.theme === "dark" || prefs.theme === "system") {
      applyThemeChoice(prefs.theme);
    }
    if (prefs.themeName && (THEME_NAMES as readonly string[]).includes(prefs.themeName)) {
      const name = prefs.themeName as ThemeName;
      applyThemeName(name, true);
      setThemeName(name);
    }
    if (prefs.locale === "zh" || prefs.locale === "en") {
      setLocale(prefs.locale, { persist: true });
    }
    if (prefs.panelPosition === "left" || prefs.panelPosition === "right" || prefs.panelPosition === "top" || prefs.panelPosition === "bottom") {
      setPanelPosition(prefs.panelPosition);
    }
    if (prefs.endpoint?.model) {
      // Writes localStorage only; applyHostWorkspace / newSession read it back.
      saveEndpointPref(prefs.endpoint.cwd, {
        model: prefs.endpoint.model,
        providerId: prefs.endpoint.providerId || "_active",
      });
    }
  } finally {
    suppressHostPrefsEcho.current = false;
  }
}

type AppCommonProps = Omit<LayoutProps, "surface" | "onSwitch">;

interface AppShellProps {
  cp: Codepilot;
  surface: Surface;
  layout: Layout;
  common: AppCommonProps;
  bridge: HostBridge | null;
  onOpenFile(rawPath: string, lineArg?: number): void;
  onOpenDiff(toolCallId: string): void;
  onInsertCode(text: string): boolean;
}

function AppShell({ cp, surface, layout, common, bridge, onOpenFile, onOpenDiff, onInsertCode }: AppShellProps): React.ReactElement {
  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {layout !== "embedded" && surface.desktop ? <DesktopTitleBar /> : null}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <Suspense fallback={<div className="flex h-full w-full items-center justify-center text-[12px] text-[var(--color-ink-faint)]">{t("Loading…")}</div>}>
          {layout === "embedded" ? (
            <EmbeddedLayout {...common} bridge={bridge} onOpenFile={onOpenFile} onOpenDiff={onOpenDiff} onInsertCode={onInsertCode} />
          ) : layout === "agent" ? (
            <AgentLayout {...common} surface={surface} onSwitch={() => common.switchLayout("web")} />
          ) : (
            <WebLayout {...common} surface={surface} onSwitch={() => common.switchLayout("agent")} />
          )}
        </Suspense>
        {/* First-run guide only on the standalone web/desktop surface, not the
          IDE-embedded or remote-paired surfaces (those have their own flows). */}
        {layout !== "embedded" && !surface.remote && (
          <Suspense fallback={null}>
            <OnboardingGuide cp={cp} onOpenSettings={() => window.dispatchEvent(new Event("codepilot:open-settings"))} />
          </Suspense>
        )}
      </div>
      <Toast text={cp.state.notice ? t(cp.state.notice) : undefined} onDone={() => cp.notify(undefined)} />
    </div>
  );
}

function applySystemThemeEffect(
  themePreference: ThemePreference,
  surfaceHost: Surface["host"],
  setTheme: React.Dispatch<React.SetStateAction<Theme>>,
): (() => void) | undefined {
  if (themePreference !== "system" || surfaceHost) return;
  if (typeof window === "undefined" || !window.matchMedia) return;
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const apply = (): void => setTheme(mq.matches ? "dark" : "light");
  apply();
  mq.addEventListener("change", apply);
  return () => mq.removeEventListener("change", apply);
}

function notifyTurnCompleteEffect(
  status: Codepilot["state"]["status"],
  rows: Codepilot["state"]["rows"],
  sessions: Codepilot["state"]["sessions"],
  sessionId: Codepilot["state"]["sessionId"],
  runStartRef: { current: number | undefined },
  prevStatusRef: { current: Codepilot["state"]["status"] },
): void {
  const prev = prevStatusRef.current;
  if (prev === "idle" && status !== "idle") {
    runStartRef.current = Date.now();
    primeNotifications();
  } else if (prev !== "idle" && status === "idle") {
    const last = [...rows].reverse().find((r) => r.kind === "message" && r.msg.role === "assistant");
    const body = last?.kind === "message" ? last.msg.text.slice(0, 140) : "";
    notifyTurnComplete({
      title: sessions.find((s) => s.id === sessionId)?.title || "CodePilot",
      body: body || t("Ready"),
      startedAt: runStartRef.current,
      onClick: () => window.focus(),
    });
    runStartRef.current = undefined;
  }
  prevStatusRef.current = status;
}

const ACTIVITY_FAVICON = (color: string): string =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="13" fill="#111827"/><circle cx="16" cy="16" r="6" fill="${color}"/><circle cx="25" cy="7" r="7" fill="${color}" stroke="#111827" stroke-width="2"/></svg>`,
  )}`;

function permissionNotificationPreview(req: PendingPermission): string {
  const input = req.input && typeof req.input === "object" ? (req.input as Record<string, unknown>) : null;
  const command = typeof input?.command === "string" ? (input.command.trim().split(/\r?\n/, 1)[0] ?? "") : "";
  const label = req.toolName === "bash" && command ? command.slice(0, 120) : req.toolName;
  return t("Approval needed: {tool}").replaceAll("{tool}", label);
}

function questionNotificationPreview(req: PendingQuestion): string {
  const first = req.questions[0];
  const label = (first?.header || first?.question || "").trim().slice(0, 120);
  return label ? t("Waiting for your answer: {question}").replaceAll("{question}", label) : t("Waiting for your answer");
}

function notifyPermissionPendingEffect(
  pendingInput: readonly PendingPermission[] | undefined,
  active: PendingPermission | undefined,
  sessions: Codepilot["state"]["sessions"],
  notified: { current: Set<string> },
  onOpenSession: (sessionId: string) => void,
  onDecide: (requestId: string, actionId: string) => void,
): (() => void) | undefined {
  const pending = pendingInput ?? [];
  if (pending.length === 0) {
    notified.current.clear();
    return undefined;
  }
  for (const id of Array.from(notified.current)) {
    if (!pending.some((p) => p.requestId === id)) notified.current.delete(id);
  }
  const target = active ?? pending[0];
  if (!target) return undefined;
  const maybeNotify = (): void => {
    if (!isWindowUnfocused() || notified.current.has(target.requestId)) return;
    notified.current.add(target.requestId);
    const title = sessions.find((s) => s.id === target.sessionId)?.title || "CodePilot";
    const body = pending.length > 1 ? t("{n} approvals are waiting").replaceAll("{n}", String(pending.length)) : permissionNotificationPreview(target);
    notifyPermissionPending({
      requestId: target.requestId,
      title,
      body,
      actions: [
        { id: "allow", text: t("Allow once") },
        { id: "deny", text: t("Deny") },
      ],
      onAction: (actionId) => onDecide(target.requestId, actionId),
      onClick: () => {
        window.focus();
        onOpenSession(target.sessionId);
      },
    });
  };
  maybeNotify();
  const onAway = (): void => {
    if (isWindowUnfocused()) maybeNotify();
  };
  window.addEventListener("blur", onAway);
  document.addEventListener("visibilitychange", onAway);
  return () => {
    window.removeEventListener("blur", onAway);
    document.removeEventListener("visibilitychange", onAway);
  };
}

function notifyQuestionPendingEffect(
  pendingInput: readonly PendingQuestion[] | undefined,
  active: PendingQuestion | undefined,
  sessions: Codepilot["state"]["sessions"],
  notified: { current: Set<string> },
  onOpenSession: (sessionId: string) => void,
): (() => void) | undefined {
  const pending = pendingInput ?? [];
  if (pending.length === 0) {
    notified.current.clear();
    return undefined;
  }
  for (const id of Array.from(notified.current)) {
    if (!pending.some((p) => p.requestId === id)) notified.current.delete(id);
  }
  const target = active ?? pending[0];
  if (!target) return undefined;
  const maybeNotify = (): void => {
    if (!isWindowUnfocused() || notified.current.has(target.requestId)) return;
    notified.current.add(target.requestId);
    const title = sessions.find((s) => s.id === target.sessionId)?.title || "CodePilot";
    const body = pending.length > 1 ? t("{n} questions are waiting").replaceAll("{n}", String(pending.length)) : questionNotificationPreview(target);
    notifyQuestionPending({
      requestId: target.requestId,
      title,
      body,
      onClick: () => {
        window.focus();
        onOpenSession(target.sessionId);
      },
    });
  };
  maybeNotify();
  const onAway = (): void => {
    if (isWindowUnfocused()) maybeNotify();
  };
  window.addEventListener("blur", onAway);
  document.addEventListener("visibilitychange", onAway);
  return () => {
    window.removeEventListener("blur", onAway);
    document.removeEventListener("visibilitychange", onAway);
  };
}

function notifyBackgroundWaitingEffect(
  waiting: Codepilot["state"]["waiting"],
  pendingPermissions: readonly PendingPermission[] | undefined,
  pendingQuestions: readonly PendingQuestion[] | undefined,
  activeSessionId: string | undefined,
  sessions: Codepilot["state"]["sessions"],
  notified: { current: Set<string> },
  onOpenSession: (sessionId: string) => void,
): () => void {
  const pendingIds = new Set<string>([...(pendingPermissions ?? []).map((p) => p.sessionId), ...(pendingQuestions ?? []).map((p) => p.sessionId)]);
  const entries: Array<{ key: string; sessionId: string; kind: "permission" | "question" }> = [];
  for (const [sessionId, kinds] of Object.entries(waiting)) {
    if (sessionId === activeSessionId || pendingIds.has(sessionId) || kinds.length === 0) continue;
    const kind = kinds.includes("question") && !kinds.includes("permission") ? "question" : "permission";
    entries.push({ key: `${sessionId}:${kind}`, sessionId, kind });
  }
  const activeKeys = new Set(entries.map((e) => e.key));
  const maybeNotify = (): void => {
    for (const key of Array.from(notified.current)) {
      if (!activeKeys.has(key)) notified.current.delete(key);
    }
    if (!isWindowUnfocused()) return;
    for (const entry of entries) {
      if (notified.current.has(entry.key)) continue;
      notified.current.add(entry.key);
      const title = sessions.find((s) => s.id === entry.sessionId)?.title || "CodePilot";
      notifySessionWaiting({
        sessionId: entry.sessionId,
        kind: entry.kind,
        title,
        body: entry.kind === "question" ? t("Waiting for your answer") : t("Waiting for your approval"),
        onClick: () => {
          window.focus();
          onOpenSession(entry.sessionId);
        },
      });
    }
  };
  maybeNotify();
  window.addEventListener("blur", maybeNotify);
  document.addEventListener("visibilitychange", maybeNotify);
  return () => {
    window.removeEventListener("blur", maybeNotify);
    document.removeEventListener("visibilitychange", maybeNotify);
  };
}

function activityIndicatorEffect(
  status: Codepilot["state"]["status"],
  permission: PendingPermission | undefined,
  pendingPermissionCount: number,
  question: PendingQuestion | undefined,
  pendingQuestionCount: number,
  sessionId: Codepilot["state"]["sessionId"],
  sessions: Codepilot["state"]["sessions"],
  waitingBySession: Codepilot["state"]["waiting"],
  originalFavicon: { current: string | null },
): void {
  const waitingPermission = status === "waiting_permission" || permission !== undefined || pendingPermissionCount > 0;
  const waitingQuestion = status === "waiting_question" || question !== undefined || pendingQuestionCount > 0;
  const backgroundWaiting = Object.entries(waitingBySession ?? {}).filter(([id, kinds]) => id !== sessionId && kinds.length > 0);
  const backgroundPermission = backgroundWaiting.some(([, kinds]) => kinds.includes("permission"));
  const backgroundQuestion = backgroundWaiting.some(([, kinds]) => kinds.includes("question"));
  const waiting = waitingPermission || waitingQuestion || backgroundWaiting.length > 0;
  const busy = status !== "idle" || waitingPermission || waitingQuestion;
  const anySessionRunning = sessions.some((s) => s.running === true);
  const running = busy || anySessionRunning || backgroundWaiting.length > 0;
  const waitingLabel =
    waitingPermission || backgroundPermission ? t("Approval needed") : waitingQuestion || backgroundQuestion ? t("Question waiting") : t("Working");
  const activeTitle = sessions.find((s) => s.id === sessionId)?.title || (sessionId ? t("New chat") : "CodePilot");
  document.title = running ? `● ${activeTitle} — ${waitingLabel}` : activeTitle === "CodePilot" ? "CodePilot" : `${activeTitle} — CodePilot`;
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (link) {
    if (originalFavicon.current === null) originalFavicon.current = link.getAttribute("href") ?? "./favicon-32.png";
    link.href = running ? ACTIVITY_FAVICON(waiting ? "#f59e0b" : "#3b82f6") : originalFavicon.current;
  }
  window.codepilotDesktop?.setActivityState?.({
    running,
    waiting,
    description: waitingLabel,
  });
}

function cycleThemePreference(
  themePreferenceRef: { current: ThemePreference },
  hostThemeRef: { current: Theme | undefined },
  surfaceHost: Surface["host"],
  applyThemeChoice: (preference: ThemePreference, hostTheme?: Theme) => void,
  pushHostPrefs: (prefs: HostUiPrefs) => void,
): void {
  const order: ThemePreference[] = ["light", "dark", "system"];
  const current = resolveTheme(themePreferenceRef.current, surfaceHost, hostThemeRef.current);
  // Skip candidates that resolve to the SAME visual theme — a click that
  // changes nothing reads as lag, not as a cycle through "system".
  for (let step = 1; step <= order.length; step++) {
    const idx = order.indexOf(themePreferenceRef.current);
    const next = order[(idx + step) % order.length]!;
    if (resolveTheme(next, surfaceHost, hostThemeRef.current) !== current || step === order.length) {
      applyThemeChoice(next);
      pushHostPrefs({ theme: next });
      return;
    }
  }
}

function openFileInHost(bridge: HostBridge | null, client: Codepilot["client"], cwd: string, rawPath: string, lineArg: number | undefined): void {
  // A clicked reference may carry a trailing `:line(:col)` (e.g.
  // "src/foo.ts:42"); strip it so the host opens the real file.
  const ref = parseReference(rawPath);
  const path = ref.path;
  const line = lineArg ?? ref.line;
  if (bridge) bridge.post({ type: "openFile", path, line });
  else void openResolvedPath(client, cwd, path);
}

/** Surface pending-approval notifications while the window is unfocused. */
function usePermissionPendingNotifications(cp: Codepilot): void {
  const latestRef = useRef(cp);
  latestRef.current = cp;
  const notifiedPermissionsRef = useRef<Set<string>>(new Set());
  useEffect(
    () =>
      notifyPermissionPendingEffect(
        cp.state.pending?.permissions,
        cp.state.permission,
        cp.state.sessions,
        notifiedPermissionsRef,
        (sessionId) => {
          const current = latestRef.current;
          if (sessionId && current.state.sessionId !== sessionId) void current.resumeSession(sessionId);
        },
        (requestId, actionId) => {
          const decision = actionId === "allow" ? "allow" : actionId === "deny" ? "deny" : undefined;
          if (!decision) return;
          const current = latestRef.current;
          const pending = current.state.permission;
          const local = pending?.requestId === requestId || (current.state.pending?.permissions ?? []).some((p) => p.requestId === requestId);
          if (local) {
            void current.decidePermission(decision, requestId);
          } else {
            void current.client.respondPermission(requestId, decision).catch((err: unknown) => {
              const message = describeError(err);
              if (!/no pending (?:permission|question) request|unknown session/i.test(message)) current.notify(message);
            });
          }
        },
      ),
    [cp.state.pending, cp.state.permission, cp.state.sessions],
  );
}

function useQuestionPendingNotifications(cp: Codepilot): void {
  const latestRef = useRef(cp);
  latestRef.current = cp;
  const notifiedQuestionsRef = useRef<Set<string>>(new Set());
  useEffect(
    () =>
      notifyQuestionPendingEffect(cp.state.pending?.questions, cp.state.question, cp.state.sessions, notifiedQuestionsRef, (sessionId) => {
        const current = latestRef.current;
        if (sessionId && current.state.sessionId !== sessionId) void current.resumeSession(sessionId);
      }),
    [cp.state.pending, cp.state.question, cp.state.sessions],
  );
}

function useBackgroundWaitingNotifications(cp: Codepilot): void {
  const latestRef = useRef(cp);
  latestRef.current = cp;
  const notifiedWaitingRef = useRef<Set<string>>(new Set());
  useEffect(
    () =>
      notifyBackgroundWaitingEffect(
        cp.state.waiting,
        cp.state.pending?.permissions,
        cp.state.pending?.questions,
        cp.state.sessionId,
        cp.state.sessions,
        notifiedWaitingRef,
        (sessionId) => {
          const current = latestRef.current;
          if (sessionId && current.state.sessionId !== sessionId) void current.resumeSession(sessionId);
        },
      ),
    [cp.state.waiting, cp.state.pending, cp.state.sessionId, cp.state.sessions],
  );
}

export function App(): React.ReactElement {
  useLocale();
  const surface = useMemo<Surface>(detectSurface, []);
  const [layout, setLayout] = useState<Layout>(surface.layout);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => initialThemePreference(surface.host));
  const hostThemeRef = useRef<Theme | undefined>(undefined);
  const [theme, setTheme] = useState<Theme>(() => resolveTheme(initialThemePreference(surface.host), surface.host));
  const [themeName, setThemeName] = useState<ThemeName>(initialThemeName);
  const [panelPosition, setPanelPositionState] = useState<PanelPosition>("left");
  const cp = useCodepilot();
  const cpRef = useRef(cp);
  cpRef.current = cp;
  const [draft, setDraft] = useState("");
  const bridgeRef = useRef<HostBridge | null>(null);
  if (surface.host && bridgeRef.current === null) bridgeRef.current = new HostBridge(surface.host);
  const themePreferenceRef = useRef(themePreference);
  themePreferenceRef.current = themePreference;

  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => applyFontScale(), []);
  useEffect(() => applyThemeName(themeName), [themeName]);
  useEffect(() => applyLayout(layout), [layout]);

  // OS prefers-color-scheme when preference is system and not inside an IDE host.
  useEffect(() => applySystemThemeEffect(themePreference, surface.host, setTheme), [themePreference, surface.host]);

  // Notify when a long turn finishes while the window is in the background.
  const runStartRef = useRef<number | undefined>(undefined);
  const prevStatusRef = useRef(cp.state.status);
  useEffect(
    () => notifyTurnCompleteEffect(cp.state.status, cp.state.rows, cp.state.sessions, cp.state.sessionId, runStartRef, prevStatusRef),
    [cp.state.status, cp.state.rows, cp.state.sessions, cp.state.sessionId],
  );

  usePermissionPendingNotifications(cp);
  useQuestionPendingNotifications(cp);
  useBackgroundWaitingNotifications(cp);

  // Running/waiting indicators in the browser tab, favicon, and desktop shell.
  const originalFaviconRef = useRef<string | null>(null);
  useEffect(
    () =>
      activityIndicatorEffect(
        cp.state.status,
        cp.state.permission,
        cp.state.pending?.permissions.length ?? 0,
        cp.state.question,
        cp.state.pending?.questions.length ?? 0,
        cp.state.sessionId,
        cp.state.sessions,
        cp.state.waiting,
        originalFaviconRef,
      ),
    [cp.state.status, cp.state.permission, cp.state.pending, cp.state.question, cp.state.sessionId, cp.state.sessions, cp.state.waiting],
  );
  useEffect(
    () => () => {
      window.codepilotDesktop?.setActivityState?.({ running: false, waiting: false });
    },
    [],
  );

  /** Skip mirroring prefs we just applied from the host (avoids echo loops). */
  const suppressHostPrefsEcho = useRef(false);

  const pushHostPrefs = useCallback((prefs: HostUiPrefs) => {
    if (suppressHostPrefsEcho.current) return;
    bridgeRef.current?.post({ type: "prefs/set", prefs });
  }, []);

  const applyThemeChoice = useCallback(
    (preference: ThemePreference, hostTheme?: Theme) => {
      saveThemePreference(preference);
      setThemePreference(preference);
      const resolved = resolveTheme(preference, surface.host, hostTheme ?? hostThemeRef.current);
      applyTheme(resolved);
      setTheme(resolved);
    },
    [surface.host],
  );

  const applySharedPrefs = useCallback(
    (prefs: HostUiPrefs | undefined) => {
      applyHostSharedPrefs(prefs, {
        suppressHostPrefsEcho,
        applyThemeChoice,
        setThemeName,
        setPanelPosition: setPanelPositionState,
      });
    },
    [applyThemeChoice],
  );

  const toggleTheme = useCallback(() => {
    cycleThemePreference(themePreferenceRef, hostThemeRef, surface.host, applyThemeChoice, pushHostPrefs);
  }, [applyThemeChoice, pushHostPrefs, surface.host]);

  const setThemePersist = useCallback(
    (next: ThemePreference) => {
      applyThemeChoice(next);
      pushHostPrefs({ theme: next });
    },
    [applyThemeChoice, pushHostPrefs],
  );

  const setThemeNamePersist = useCallback(
    (next: ThemeName) => {
      applyThemeName(next, true);
      setThemeName(next);
      pushHostPrefs({ themeName: next });
    },
    [pushHostPrefs],
  );

  const setLocalePersist = useCallback(
    (next: Locale) => {
      setLocale(next, { persist: true });
      pushHostPrefs({ locale: next });
    },
    [pushHostPrefs],
  );

  const setPanelPositionPersist = useCallback(
    (next: PanelPosition) => {
      setPanelPositionState(next);
      pushHostPrefs({ panelPosition: next });
    },
    [pushHostPrefs],
  );

  const switchLayout = useCallback((next: Layout) => {
    saveLayout(next);
    setLayout(next);
  }, []);

  // ---- connection bootstrap
  const booted = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: connect effect runs once with the host bridge closures
  useEffect(
    () =>
      bootstrapConnectionEffect({
        booted,
        bridgeRef,
        cp,
        cpRef,
        surface,
        hostThemeRef,
        themePreferenceRef,
        suppressHostPrefsEcho,
        applySharedPrefs,
        pushHostPrefs,
        setDraft,
        setTheme,
      }),
    [],
  );

  const openFile = useCallback(
    (rawPath: string, lineArg?: number) => openFileInHost(bridgeRef.current, cp.client, cp.state.cwd, rawPath, lineArg),
    [cp.state.cwd, cp.client],
  );

  const openDiff = useCallback((toolCallId: string) => {
    bridgeRef.current?.post({ type: "openDiff", toolCallId });
  }, []);

  // Insert a code snippet at the IDE editor's caret (embedded only; host writes
  // the active editor, never disk). Returns false when no host is present so the
  // caller can fall back to copy.
  const insertIntoEditor = useCallback((text: string): boolean => {
    if (!bridgeRef.current) return false;
    bridgeRef.current.post({ type: "insertText", text });
    return true;
  }, []);

  const common = {
    cp,
    draft,
    setDraft,
    theme,
    themePreference,
    toggleTheme,
    setThemePersist,
    themeName,
    setThemeNamePersist,
    setLocalePersist,
    panelPosition,
    setPanelPosition: setPanelPositionPersist,
    layout,
    switchLayout,
  };

  return (
    <AppShell
      cp={cp}
      surface={surface}
      layout={layout}
      common={common}
      bridge={bridgeRef.current}
      onOpenFile={openFile}
      onOpenDiff={openDiff}
      onInsertCode={insertIntoEditor}
    />
  );
}

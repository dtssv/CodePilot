// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
import type { AgentMode, PermissionMode } from "@codepilot/core";
import type React from "react";
import { useState } from "react";
import { getLocale, type Locale, t } from "../../i18n.js";
import {
  type FontScale,
  loadDefaultReasoningEffort,
  loadFontScale,
  loadSendKey,
  type SendKey,
  saveDefaultAgentMode,
  saveFontScale,
  savePermissionMode,
  saveSendKey,
} from "../../prefs.js";
import type { SearchEngineInfo } from "../../protocol/client.js";
import type { SandboxStatusInfo } from "../../protocol/clientTypes.js";
import { REASONING_EFFORTS, type ReasoningEffort } from "../../reasoningEffort.js";
import { sandboxStatusHint } from "../../sandboxStatus.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import { type Layout, THEME_NAMES, type ThemeName, type ThemePreference } from "../../surface.js";
import { Toggle } from "../Toggle.js";
import { effortLabel } from "../thinkingEffortChoices.js";
import { GeneralRow } from "./GeneralRow.js";
import { listTemplateEnvVars, parseHeaderLines } from "./helpers.js";
import { THEME_NAME_LABELS } from "./types.js";

export type PanelPosition = "left" | "right" | "top" | "bottom";

export type GeneralPane = "general" | "appearance" | "conversation" | "search";

export type GeneralSectionProps = {
  pane: GeneralPane;
  cp: Codepilot;
  state: Codepilot["state"];
  themePreference: ThemePreference;
  onTheme: (theme: ThemePreference) => void;
  themeName: ThemeName;
  onThemeName: (name: ThemeName) => void;
  onLocale: (locale: Locale) => void;
  /** VS Code-family host only — chat dock side. */
  panelPosition?: PanelPosition;
  onPanelPosition?: (position: PanelPosition) => void;
  layout: Layout;
  onLayout: (layout: Layout) => void;
  permissionMode: PermissionMode;
  setPermissionModeState: (mode: PermissionMode) => void;
  setNotice: (v: string | undefined) => void;
  lanAccess: boolean | null;
  lanBusy: boolean;
  toggleLanAccess: (next: boolean) => Promise<void>;
  sandboxMode: "off" | "workspace-write" | "read-only" | null;
  sandboxStatus: SandboxStatusInfo | null;
  sandboxBusy: boolean;
  changeSandboxMode: (next: "off" | "workspace-write" | "read-only") => Promise<void>;
  provisionSandboxNetwork: () => Promise<void>;
  updateInfo: {
    current: string;
    latest: string | null;
    available: boolean;
    canAutoApply: boolean;
  } | null;
  updateBusy: boolean;
  applyUpdate: () => Promise<void>;
  checkUpdate: () => Promise<void>;
  imgGen: {
    baseURL: string;
    apiKey: string;
    model: string;
    enabled: boolean;
    hasApiKey: boolean;
  };
  setImgGen: React.Dispatch<React.SetStateAction<GeneralSectionProps["imgGen"]>>;
  saveImageGen: () => Promise<void>;
  search: {
    engines: SearchEngineInfo[];
    choice: string;
    apiKey: string;
    hasApiKey: boolean;
    customUrl: string;
    env: Record<string, string>;
    customDraft: {
      method: "GET" | "POST";
      url: string;
      headersText: string;
      body: string;
      resultsPath: string;
      titleField: string;
      urlField: string;
      snippetField: string;
    };
  };
  setSearch: React.Dispatch<React.SetStateAction<GeneralSectionProps["search"]>>;
  selectedEngine: SearchEngineInfo | undefined;
  saveWebSearch: () => Promise<void>;
  busy: boolean;
};

const CARD =
  "divide-y divide-[var(--color-edge-subtle)] overflow-hidden rounded-[12px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]";

function GeneralPreferencesPane({
  layout,
  onLayout,
  panelPosition,
  onPanelPosition,
  onLocale,
}: {
  layout: Layout;
  onLayout: (layout: Layout) => void;
  panelPosition?: PanelPosition;
  onPanelPosition?: (position: PanelPosition) => void;
  onLocale: (locale: Locale) => void;
}): React.ReactElement {
  return (
    <div className={CARD}>
      <GeneralRow title={t("Language")} detail={t("Interface language")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={getLocale()}
          aria-label={t("Language")}
          onChange={(e) => onLocale(e.target.value as Locale)}
        >
          <option value="zh">{t("Chinese")}</option>
          <option value="en">{t("English")}</option>
        </select>
      </GeneralRow>
      {layout === "embedded" && onPanelPosition && (
        <GeneralRow title={t("Panel position")}>
          <select
            className="cp-input cp-select py-1.5 text-[13px]"
            value={panelPosition ?? "left"}
            aria-label={t("Panel position")}
            onChange={(e) => onPanelPosition(e.target.value as PanelPosition)}
          >
            <option value="left">{t("Left")}</option>
            <option value="right">{t("Right")}</option>
            <option value="top">{t("Top")}</option>
            <option value="bottom">{t("Bottom")}</option>
          </select>
        </GeneralRow>
      )}
      {layout !== "embedded" && (
        <GeneralRow title={t("Layout")} detail={t("Choose the workspace layout")}>
          <select
            className="cp-input cp-select py-1.5 text-[13px]"
            value={layout}
            aria-label={t("Layout")}
            onChange={(e) => onLayout(e.target.value as Layout)}
          >
            <option value="web">{t("Code view")}</option>
            <option value="agent">{t("Agent view")}</option>
          </select>
        </GeneralRow>
      )}
    </div>
  );
}

function AppearancePane({
  themePreference,
  onTheme,
  themeName,
  onThemeName,
  fontScale,
  onFontScale,
}: {
  themePreference: ThemePreference;
  onTheme: (theme: ThemePreference) => void;
  themeName: ThemeName;
  onThemeName: (name: ThemeName) => void;
  fontScale: FontScale;
  onFontScale: (next: FontScale) => void;
}): React.ReactElement {
  return (
    <div className={CARD}>
      <GeneralRow title={t("Theme")} detail={t("Light, dark, or follow the system")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={themePreference}
          aria-label={t("Theme")}
          onChange={(e) => onTheme(e.target.value as ThemePreference)}
        >
          <option value="system">{t("System")}</option>
          <option value="light">{t("Light")}</option>
          <option value="dark">{t("Dark")}</option>
        </select>
      </GeneralRow>
      <GeneralRow title={t("Palette")} detail={t("Named color palette")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={themeName}
          aria-label={t("Palette")}
          onChange={(e) => onThemeName(e.target.value as ThemeName)}
        >
          {THEME_NAMES.map((name) => (
            <option key={name} value={name}>
              {t(THEME_NAME_LABELS[name])}
            </option>
          ))}
        </select>
      </GeneralRow>
      <GeneralRow title={t("Font size")} detail={t("Scales the interface text")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={fontScale}
          aria-label={t("Font size")}
          onChange={(e) => onFontScale(e.target.value as FontScale)}
        >
          <option value="small">{t("Small")}</option>
          <option value="default">{t("Default")}</option>
          <option value="large">{t("Large")}</option>
        </select>
      </GeneralRow>
    </div>
  );
}

function ConversationPane({
  cp,
  state,
  permissionMode,
  setPermissionModeState,
  setNotice,
  defaultEffort,
  onDefaultEffort,
  sendKey,
  onSendKey,
  sandboxMode,
  sandboxStatus,
  sandboxBusy,
  changeSandboxMode,
  provisionSandboxNetwork,
}: {
  cp: Codepilot;
  state: Codepilot["state"];
  permissionMode: PermissionMode;
  setPermissionModeState: (mode: PermissionMode) => void;
  setNotice: (v: string | undefined) => void;
  defaultEffort: ReasoningEffort | "";
  onDefaultEffort: (next: ReasoningEffort | undefined) => void;
  sendKey: SendKey;
  onSendKey: (next: SendKey) => void;
  sandboxMode: "off" | "workspace-write" | "read-only" | null;
  sandboxStatus: SandboxStatusInfo | null;
  sandboxBusy: boolean;
  changeSandboxMode: (next: "off" | "workspace-write" | "read-only") => Promise<void>;
  provisionSandboxNetwork: () => Promise<void>;
}): React.ReactElement {
  return (
    <div className={CARD}>
      <GeneralRow title={t("Permission mode")} detail={t("How tool calls are approved")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={permissionMode}
          aria-label={t("Permission mode")}
          onChange={(e) => {
            const next = e.target.value as PermissionMode;
            setPermissionModeState(next);
            savePermissionMode(next);
            if (state.sessionId) {
              void cp.client.setPermissionMode(state.sessionId, next).catch(() => undefined);
            }
            setNotice(state.sessionId ? t("Permission mode saved — applies now and on next connect.") : t("Permission mode saved — applies on next connect."));
          }}
        >
          <option value="ask">{t("Ask every time")}</option>
          <option value="auto-edit">{t("Auto-edit")}</option>
          <option value="auto">{t("Auto (classifier)")}</option>
          <option value="dont-ask">{t("Don't ask (deny unprompted)")}</option>
          <option value="yolo">{t("Full access (YOLO)")}</option>
        </select>
      </GeneralRow>
      <GeneralRow title={t("Default mode")} detail={t("Mode used when a session starts")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={state.agentMode}
          aria-label={t("Default mode")}
          onChange={(e) => {
            const next = e.target.value as AgentMode;
            saveDefaultAgentMode(next);
            void cp.setMode(next);
          }}
        >
          <option value="chat">{t("Ask")}</option>
          <option value="plan">{t("Plan")}</option>
          <option value="agent">{t("Agent")}</option>
        </select>
      </GeneralRow>
      <GeneralRow title={t("Default intensity")} detail={t("Thinking intensity used when a model has no override")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={defaultEffort}
          aria-label={t("Default intensity")}
          onChange={(e) => {
            const raw = e.target.value;
            const next = raw === "" ? undefined : (raw as ReasoningEffort);
            onDefaultEffort(next);
          }}
        >
          <option value="">{t("Not set")}</option>
          {REASONING_EFFORTS.map((tier) => (
            <option key={tier} value={tier}>
              {effortLabel(tier)}
            </option>
          ))}
        </select>
      </GeneralRow>
      <GeneralRow title={t("Send shortcut")} detail={t("Which key sends the message")}>
        <select
          className="cp-input cp-select py-1.5 text-[13px]"
          value={sendKey}
          aria-label={t("Send shortcut")}
          onChange={(e) => onSendKey(e.target.value as SendKey)}
        >
          <option value="enter">{t("Enter to send")}</option>
          <option value="mod-enter">{t("Ctrl+Enter to send")}</option>
        </select>
      </GeneralRow>
      {sandboxMode !== null && (
        <GeneralRow title={t("Tool sandbox")} hint={sandboxStatusHint(sandboxStatus)} detail={t("Limits where tools can write")}>
          <div className="flex flex-col items-end gap-1.5">
            <select
              className="cp-input cp-select py-1.5 text-[13px]"
              value={sandboxMode}
              aria-label={t("Tool sandbox")}
              disabled={sandboxBusy}
              onChange={(e) => void changeSandboxMode(e.target.value as "off" | "workspace-write" | "read-only")}
            >
              <option value="workspace-write">{t("Workspace write")}</option>
              <option value="read-only">{t("Read-only")}</option>
              <option value="off">{t("Off (no sandbox)")}</option>
            </select>
            {sandboxStatus?.backend === "win32-acl" && sandboxStatus.missing?.includes("network-namespace") ? (
              <>
                <button type="button" className="cp-btn py-1 text-[11px]" disabled={sandboxBusy} onClick={() => void provisionSandboxNetwork()}>
                  {sandboxBusy ? `${t("Applying")}…` : t("Set up network sandbox")}
                </button>
                <span className="max-w-[22rem] text-right text-[10px] text-[var(--color-ink-faint)]">
                  {t("One-time administrator setup (UAC) enables enforced network isolation for the Windows sandbox.")}
                </span>
              </>
            ) : null}
          </div>
        </GeneralRow>
      )}
    </div>
  );
}

function LanAccessCard({
  lanAccess,
  lanBusy,
  toggleLanAccess,
}: {
  lanAccess: boolean;
  lanBusy: boolean;
  toggleLanAccess: (next: boolean) => Promise<void>;
}): React.ReactElement {
  return (
    <div className={CARD}>
      <GeneralRow title={t("Allow phone access (same Wi‑Fi)")}>
        <span className="flex shrink-0 items-center gap-2 text-[12px] text-[var(--color-ink-faint)]">
          {lanBusy ? `${t("Applying")}…` : undefined}
          <Toggle checked={lanAccess} disabled={lanBusy} onChange={(next) => void toggleLanAccess(next)} />
        </span>
      </GeneralRow>
    </div>
  );
}

function EngineUpdatesCard({
  updateInfo,
  updateBusy,
  applyUpdate,
  checkUpdate,
  connected,
}: {
  updateInfo: GeneralSectionProps["updateInfo"];
  updateBusy: boolean;
  applyUpdate: () => Promise<void>;
  checkUpdate: () => Promise<void>;
  connected: boolean;
}): React.ReactElement {
  return (
    <div className="overflow-hidden rounded-[12px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)]">
      <GeneralRow
        title={t("Engine updates")}
        hint={
          updateInfo
            ? `${t("Current")}: ${updateInfo.current}${updateInfo.available ? ` → ${updateInfo.latest ?? ""}` : ` · ${t("up to date")}`}`
            : t("Check for a newer engine")
        }
      >
        <div className="flex shrink-0 items-center gap-2">
          {updateInfo?.available && updateInfo.canAutoApply && (
            <button type="button" className="cp-btn py-1.5 text-[12px]" disabled={updateBusy} onClick={() => void applyUpdate()}>
              {t("Install update")}
            </button>
          )}
          <button type="button" className="cp-btn-ghost py-1.5 text-[12px]" disabled={updateBusy || !connected} onClick={() => void checkUpdate()}>
            {updateBusy ? `${t("Checking")}…` : t("Check for updates")}
          </button>
        </div>
      </GeneralRow>
    </div>
  );
}

function ImageGenCard({
  imgGen,
  setImgGen,
  saveImageGen,
  busy,
  connected,
}: {
  imgGen: GeneralSectionProps["imgGen"];
  setImgGen: GeneralSectionProps["setImgGen"];
  saveImageGen: () => Promise<void>;
  busy: boolean;
  connected: boolean;
}): React.ReactElement {
  return (
    <div className="overflow-hidden rounded-[12px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-4">
      <div className="flex items-center justify-between">
        <div className="text-[13px] font-medium text-[var(--color-ink)]">{t("Image generation")}</div>
        <Toggle checked={imgGen.enabled} onChange={(next) => setImgGen((p) => ({ ...p, enabled: next }))} />
      </div>
      <div className="mt-2 space-y-2">
        <label className="block">
          <span className="cp-eyebrow">{t("Base URL")}</span>
          <input
            className="cp-input mt-0.5 w-full text-[13px]"
            placeholder="https://api.openai.com/v1"
            value={imgGen.baseURL}
            onChange={(e) => setImgGen((p) => ({ ...p, baseURL: e.target.value }))}
          />
        </label>
        <label className="block">
          <span className="cp-eyebrow">{t("API key")}</span>
          <input
            type="password"
            className="cp-input mt-0.5 w-full text-[13px]"
            placeholder={imgGen.hasApiKey ? `••••••• (${t("saved")})` : ""}
            value={imgGen.apiKey}
            onChange={(e) => setImgGen((p) => ({ ...p, apiKey: e.target.value }))}
          />
        </label>
        <label className="block">
          <span className="cp-eyebrow">{t("Model")}</span>
          <input
            className="cp-input mt-0.5 w-full text-[13px]"
            placeholder="gpt-image-1"
            value={imgGen.model}
            onChange={(e) => setImgGen((p) => ({ ...p, model: e.target.value }))}
          />
        </label>
        <button type="button" className="cp-btn py-1.5 text-[12px]" disabled={busy || !connected} onClick={() => void saveImageGen()}>
          {t("Save changes")}
        </button>
      </div>
    </div>
  );
}

function SearchEngineSelect({ search, setSearch }: { search: GeneralSectionProps["search"]; setSearch: GeneralSectionProps["setSearch"] }): React.ReactElement {
  return (
    <label className="block">
      <span className="cp-eyebrow">{t("Search engine")}</span>
      <select
        className="cp-input mt-0.5 w-full text-[13px]"
        value={search.choice}
        aria-label={t("Search engine")}
        onChange={(e) => {
          const choice = e.target.value;
          const eng = search.engines.find((x) => x.id === choice);
          setSearch((p) => ({
            ...p,
            choice,
            apiKey: "",
            // Seed env keys for non-key placeholders (e.g. SEARXNG_URL).
            env: eng
              ? Object.fromEntries(
                  listTemplateEnvVars(eng.template)
                    .filter((v) => v !== eng.keyEnvVar)
                    .map((v) => [v, p.env[v] ?? ""]),
                )
              : p.env,
            customDraft:
              choice === "__custom__" && eng == null && !p.customDraft.url
                ? {
                    ...p.customDraft,
                    url: "https://api.example.com/search?q={query}&n={max}",
                  }
                : p.customDraft,
          }));
        }}
      >
        <option value="__auto__">{t("Automatic keyless pool (default)")}</option>
        <option value="builtin:exa">{t("Exa (keyless, structured)")}</option>
        <option value="builtin:tavily">{t("Tavily (keyless, structured)")}</option>
        <option value="builtin:parallel">{t("Parallel (keyless, structured)")}</option>
        <option value="builtin:firecrawl">{t("Firecrawl (keyless, structured)")}</option>
        <option value="duckduckgo">{t("DuckDuckGo HTML fallback (explicit)")}</option>
        {search.engines.map((eng) => (
          <option key={eng.id} value={eng.id}>
            {eng.displayName}
            {eng.description ? ` — ${eng.description}` : ""}
          </option>
        ))}
        <option value="__custom__">{t("Custom JSON API…")}</option>
      </select>
    </label>
  );
}

function SearchEngineFields({
  selectedEngine,
  search,
  setSearch,
}: {
  selectedEngine: SearchEngineInfo | undefined;
  search: GeneralSectionProps["search"];
  setSearch: GeneralSectionProps["setSearch"];
}): React.ReactElement {
  return (
    <>
      {selectedEngine?.needsKey && (
        <label className="block">
          <span className="cp-eyebrow">{t("API key")}</span>
          <input
            type="password"
            className="cp-input mt-0.5 w-full text-[13px]"
            placeholder={search.hasApiKey ? `••••••• (${t("saved")})` : (selectedEngine.keyEnvVar ?? "")}
            value={search.apiKey}
            onChange={(e) => setSearch((p) => ({ ...p, apiKey: e.target.value }))}
          />
          {selectedEngine.signupUrl && (
            <span className="mt-0.5 block text-[11px] text-[var(--color-ink-faint)]">
              {t("Get a key")}: {selectedEngine.signupUrl}
            </span>
          )}
        </label>
      )}
      {selectedEngine &&
        listTemplateEnvVars(selectedEngine.template)
          .filter((v) => v !== selectedEngine.keyEnvVar)
          .map((varName) => (
            <label key={varName} className="block">
              <span className="cp-eyebrow">{varName}</span>
              <input
                className="cp-input mt-0.5 w-full text-[13px]"
                placeholder={`\${${varName}}`}
                value={search.env[varName] ?? ""}
                onChange={(e) =>
                  setSearch((p) => ({
                    ...p,
                    env: { ...p.env, [varName]: e.target.value },
                  }))
                }
              />
            </label>
          ))}
      {selectedEngine && (
        <div className="text-[11px] leading-4 text-[var(--color-ink-faint)]">
          {t("Endpoint")}: {selectedEngine.template.url}
        </div>
      )}
    </>
  );
}

function CustomSearchFields({ search, setSearch }: { search: GeneralSectionProps["search"]; setSearch: GeneralSectionProps["setSearch"] }): React.ReactElement {
  return (
    <div className="space-y-2 rounded-sm border border-[var(--color-edge-subtle)] p-2">
      <label className="block">
        <span className="cp-eyebrow">{t("URL template")}</span>
        <input
          className="cp-input mt-0.5 w-full font-mono text-[12px]"
          placeholder="https://…?q={query}&n={max}"
          value={search.customDraft.url}
          onChange={(e) =>
            setSearch((p) => ({
              ...p,
              customDraft: { ...p.customDraft, url: e.target.value },
            }))
          }
        />
        <span className="mt-0.5 block text-[11px] text-[var(--color-ink-faint)]">
          {t("Placeholders")}: {"{query} {max} {language} {region}"} · {"${ENV}"}
        </span>
      </label>
      <label className="block">
        <span className="cp-eyebrow">{t("Method")}</span>
        <select
          className="cp-input mt-0.5 w-full text-[13px]"
          value={search.customDraft.method}
          onChange={(e) =>
            setSearch((p) => ({
              ...p,
              customDraft: {
                ...p.customDraft,
                method: e.target.value === "POST" ? "POST" : "GET",
              },
            }))
          }
        >
          <option value="GET">GET</option>
          <option value="POST">POST</option>
        </select>
      </label>
      <label className="block">
        <span className="cp-eyebrow">{t("Headers (Name: value, one per line)")}</span>
        <textarea
          className="cp-input mt-0.5 w-full font-mono text-[12px]"
          rows={2}
          placeholder={"Authorization: Bearer ${MY_KEY}"}
          value={search.customDraft.headersText}
          onChange={(e) =>
            setSearch((p) => ({
              ...p,
              customDraft: { ...p.customDraft, headersText: e.target.value },
            }))
          }
        />
      </label>
      {search.customDraft.method === "POST" && (
        <label className="block">
          <span className="cp-eyebrow">{t("Body (JSON template)")}</span>
          <textarea
            className="cp-input mt-0.5 w-full font-mono text-[12px]"
            rows={2}
            placeholder={'{"q":"{query}","n":{max}}'}
            value={search.customDraft.body}
            onChange={(e) =>
              setSearch((p) => ({
                ...p,
                customDraft: { ...p.customDraft, body: e.target.value },
              }))
            }
          />
        </label>
      )}
      <label className="block">
        <span className="cp-eyebrow">{t("Results path")}</span>
        <input
          className="cp-input mt-0.5 w-full font-mono text-[12px]"
          placeholder="data.items (empty = response root array)"
          value={search.customDraft.resultsPath}
          onChange={(e) =>
            setSearch((p) => ({
              ...p,
              customDraft: { ...p.customDraft, resultsPath: e.target.value },
            }))
          }
        />
      </label>
      <div className="grid grid-cols-3 gap-2">
        {(
          [
            ["titleField", t("Title field")],
            ["urlField", t("URL field")],
            ["snippetField", t("Snippet field")],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="block">
            <span className="cp-eyebrow">{label}</span>
            <input
              className="cp-input mt-0.5 w-full font-mono text-[12px]"
              value={search.customDraft[key]}
              onChange={(e) =>
                setSearch((p) => ({
                  ...p,
                  customDraft: { ...p.customDraft, [key]: e.target.value },
                }))
              }
            />
          </label>
        ))}
      </div>
      <label className="block">
        <span className="cp-eyebrow">{t("API key (fills ${ENV} when unset)")}</span>
        <input
          type="password"
          className="cp-input mt-0.5 w-full text-[13px]"
          placeholder={search.hasApiKey ? `••••••• (${t("saved")})` : ""}
          value={search.apiKey}
          onChange={(e) => setSearch((p) => ({ ...p, apiKey: e.target.value }))}
        />
      </label>
      {listTemplateEnvVars({
        url: search.customDraft.url,
        body: search.customDraft.body,
        headers: parseHeaderLines(search.customDraft.headersText),
      }).map((varName) => (
        <label key={varName} className="block">
          <span className="cp-eyebrow">{varName}</span>
          <input
            className="cp-input mt-0.5 w-full text-[13px]"
            placeholder={`\${${varName}}`}
            value={search.env[varName] ?? ""}
            onChange={(e) =>
              setSearch((p) => ({
                ...p,
                env: { ...p.env, [varName]: e.target.value },
              }))
            }
          />
        </label>
      ))}
    </div>
  );
}

function WebSearchCard({
  search,
  setSearch,
  selectedEngine,
  saveWebSearch,
  busy,
  connected,
}: {
  search: GeneralSectionProps["search"];
  setSearch: GeneralSectionProps["setSearch"];
  selectedEngine: SearchEngineInfo | undefined;
  saveWebSearch: () => Promise<void>;
  busy: boolean;
  connected: boolean;
}): React.ReactElement {
  return (
    <div className="overflow-hidden rounded-[12px] border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] p-4">
      <div className="text-[13px] font-medium text-[var(--color-ink)]">{t("Web search")}</div>
      <div className="mt-2 space-y-2">
        <SearchEngineSelect search={search} setSearch={setSearch} />
        <SearchEngineFields selectedEngine={selectedEngine} search={search} setSearch={setSearch} />
        {search.choice === "__custom__" && <CustomSearchFields search={search} setSearch={setSearch} />}
        <button type="button" className="cp-btn py-1.5 text-[12px]" disabled={busy || !connected} onClick={() => void saveWebSearch()}>
          {t("Save changes")}
        </button>
      </div>
    </div>
  );
}

export function GeneralSection({
  pane,
  cp,
  state,
  themePreference,
  onTheme,
  themeName,
  onThemeName,
  onLocale,
  panelPosition,
  onPanelPosition,
  layout,
  onLayout,
  permissionMode,
  setPermissionModeState,
  setNotice,
  lanAccess,
  lanBusy,
  toggleLanAccess,
  sandboxMode,
  sandboxStatus,
  sandboxBusy,
  changeSandboxMode,
  provisionSandboxNetwork,
  updateInfo,
  updateBusy,
  applyUpdate,
  checkUpdate,
  imgGen,
  setImgGen,
  saveImageGen,
  search,
  setSearch,
  selectedEngine,
  saveWebSearch,
  busy,
}: GeneralSectionProps): React.ReactElement {
  const [fontScale, setFontScale] = useState<FontScale>(() => loadFontScale());
  const [sendKey, setSendKey] = useState<SendKey>(() => loadSendKey());
  const [defaultEffort, setDefaultEffort] = useState<ReasoningEffort | "">(() => loadDefaultReasoningEffort() ?? "");

  const changeFontScale = (next: FontScale): void => {
    setFontScale(next);
    saveFontScale(next);
  };
  const changeDefaultEffort = (next: ReasoningEffort | undefined): void => {
    setDefaultEffort(next ?? "");
    void cp.setDefaultReasoningEffort(next);
  };
  const changeSendKey = (next: SendKey): void => {
    setSendKey(next);
    saveSendKey(next);
  };
  const connected = state.connection === "connected";

  return (
    <div className="space-y-4">
      {pane === "general" && (
        <GeneralPreferencesPane layout={layout} onLayout={onLayout} panelPosition={panelPosition} onPanelPosition={onPanelPosition} onLocale={onLocale} />
      )}
      {pane === "appearance" && (
        <AppearancePane
          themePreference={themePreference}
          onTheme={onTheme}
          themeName={themeName}
          onThemeName={onThemeName}
          fontScale={fontScale}
          onFontScale={changeFontScale}
        />
      )}
      {pane === "conversation" && (
        <ConversationPane
          cp={cp}
          state={state}
          permissionMode={permissionMode}
          setPermissionModeState={setPermissionModeState}
          setNotice={setNotice}
          defaultEffort={defaultEffort}
          onDefaultEffort={changeDefaultEffort}
          sendKey={sendKey}
          onSendKey={changeSendKey}
          sandboxMode={sandboxMode}
          sandboxStatus={sandboxStatus}
          sandboxBusy={sandboxBusy}
          changeSandboxMode={changeSandboxMode}
          provisionSandboxNetwork={provisionSandboxNetwork}
        />
      )}
      {pane === "general" && (
        <>
          {lanAccess !== null && <LanAccessCard lanAccess={lanAccess} lanBusy={lanBusy} toggleLanAccess={toggleLanAccess} />}
          <EngineUpdatesCard updateInfo={updateInfo} updateBusy={updateBusy} applyUpdate={applyUpdate} checkUpdate={checkUpdate} connected={connected} />
        </>
      )}
      {pane === "search" && (
        <>
          <ImageGenCard imgGen={imgGen} setImgGen={setImgGen} saveImageGen={saveImageGen} busy={busy} connected={connected} />
          <WebSearchCard
            search={search}
            setSearch={setSearch}
            selectedEngine={selectedEngine}
            saveWebSearch={saveWebSearch}
            busy={busy}
            connected={connected}
          />
        </>
      )}
    </div>
  );
}

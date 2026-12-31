/**
 * Settings sub-sections: 连接器 · 自定义连接器 · 技能 · 远程 · 定时 · 通用
 */
import { lazy, Suspense } from "react";

import { type Locale, t } from "../../i18n.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import type { Layout, ThemeName, ThemePreference } from "../../surface.js";
import type { PanelPosition } from "./GeneralSection.js";
import type { SettingsExtraSection } from "./types.js";
import { useSettingsExtras } from "./useSettingsExtras.js";

export type { SettingsExtraSection } from "./types.js";

// Each settings section is loaded only when selected; the Settings / Feature
// panels otherwise stay small instead of bundling every section up front.
const CustomMcpPanel = lazy(() => import("../CustomMcpModal.js").then((m) => ({ default: m.CustomMcpPanel })));
const PluginsPanel = lazy(() => import("../PluginsPanel.js").then((m) => ({ default: m.PluginsPanel })));
const PermissionsSection = lazy(() => import("./PermissionsSection.js").then((m) => ({ default: m.PermissionsSection })));
const BrowserSection = lazy(() => import("./BrowserSection.js").then((m) => ({ default: m.BrowserSection })));
const ConnectorsSection = lazy(() => import("./ConnectorsSection.js").then((m) => ({ default: m.ConnectorsSection })));
const GatewaySection = lazy(() => import("./GatewaySection.js").then((m) => ({ default: m.GatewaySection })));
const GeneralSection = lazy(() => import("./GeneralSection.js").then((m) => ({ default: m.GeneralSection })));
const InvocationsSection = lazy(() => import("./InvocationsSection.js").then((m) => ({ default: m.InvocationsSection })));
const RemoteSection = lazy(() => import("./RemoteSection.js").then((m) => ({ default: m.RemoteSection })));
const ScheduleSection = lazy(() => import("./ScheduleSection.js").then((m) => ({ default: m.ScheduleSection })));
const MemorySection = lazy(() => import("./MemorySection.js").then((m) => ({ default: m.MemorySection })));
const SubagentsSection = lazy(() => import("./SubagentsSection.js").then((m) => ({ default: m.SubagentsSection })));
const SkillsSection = lazy(() => import("./SkillsSection.js").then((m) => ({ default: m.SkillsSection })));

function ConnectorsPane({ extras }: { extras: ReturnType<typeof useSettingsExtras> }): React.ReactElement {
  return (
    <ConnectorsSection
      connectors={extras.connectors}
      connectorsTotal={extras.connectorsTotal}
      connectorTab={extras.connectorTab}
      connectorQueryDraft={extras.connectorQueryDraft}
      setConnectorQueryDraft={extras.setConnectorQueryDraft}
      setConnectorQuery={extras.setConnectorQuery}
      setConnectorTab={extras.setConnectorTab}
      setSelected={extras.setSelected}
      setValues={extras.setValues}
      setEditCredentials={extras.setEditCredentials}
      setError={extras.setError}
      selected={extras.selected}
      values={extras.values}
      editCredentials={extras.editCredentials}
      busy={extras.busy}
      loadConnectors={extras.loadConnectors}
      saveConnector={extras.saveConnector}
      toggleConnector={extras.toggleConnector}
    />
  );
}

function SkillsPane({
  extras,
  onComposePrompt,
}: {
  extras: ReturnType<typeof useSettingsExtras>;
  onComposePrompt?: (text: string) => void;
}): React.ReactElement {
  return (
    <SkillsSection
      onComposePrompt={onComposePrompt}
      busy={extras.busy}
      startCreateViaSkillCreator={extras.startCreateViaSkillCreator}
      skillFileRef={extras.skillFileRef}
      uploadSkillArchive={extras.uploadSkillArchive}
      skillSourceDraft={extras.skillSourceDraft}
      setSkillSourceDraft={extras.setSkillSourceDraft}
      installSkillFromSource={extras.installSkillFromSource}
      skillQueryDraft={extras.skillQueryDraft}
      setSkillQueryDraft={extras.setSkillQueryDraft}
      setSkillQuery={extras.setSkillQuery}
      skillTab={extras.skillTab}
      setSkillTab={extras.setSkillTab}
      editingSkill={extras.editingSkill}
      skillActiveFile={extras.skillActiveFile}
      skillEditHint={extras.skillEditHint}
      skillFiles={extras.skillFiles}
      skillMarkdown={extras.skillMarkdown}
      setSkillMarkdown={extras.setSkillMarkdown}
      addingSkillFile={extras.addingSkillFile}
      setAddingSkillFile={extras.setAddingSkillFile}
      newSkillFilePath={extras.newSkillFilePath}
      setNewSkillFilePath={extras.setNewSkillFilePath}
      switchSkillFile={extras.switchSkillFile}
      addSkillFile={extras.addSkillFile}
      setEditingSkill={extras.setEditingSkill}
      setSkillFiles={extras.setSkillFiles}
      setSkillActiveFile={extras.setSkillActiveFile}
      saveEditSkill={extras.saveEditSkill}
      skills={extras.skills}
      installSkill={extras.installSkill}
      openEditSkill={extras.openEditSkill}
      toggleSkill={extras.toggleSkill}
      skillsTotal={extras.skillsTotal}
      loadSkills={extras.loadSkills}
    />
  );
}

export function SettingsExtras({
  cp,
  section,
  onComposePrompt,
  themePreference,
  onTheme,
  themeName,
  onThemeName,
  onLocale,
  panelPosition,
  onPanelPosition,
  layout,
  onLayout,
  invocationQuery,
}: {
  cp: Codepilot;
  section: SettingsExtraSection;
  invocationQuery?: string;
  onComposePrompt?: (text: string) => void;
  themePreference: ThemePreference;
  onTheme(theme: ThemePreference): void;
  themeName: ThemeName;
  onThemeName(name: ThemeName): void;
  onLocale(locale: Locale): void;
  panelPosition?: PanelPosition;
  onPanelPosition?(position: PanelPosition): void;
  layout: Layout;
  onLayout(layout: Layout): void;
}): React.ReactElement {
  const extras = useSettingsExtras({ cp, section, onComposePrompt });

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto p-4">
      {extras.error && (
        <div className="mb-3 rounded-sm border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {extras.error}
        </div>
      )}
      {extras.notice && (
        <div className="mb-3 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-3 py-2 text-[12px] text-[var(--color-ink)]">
          {extras.notice}
        </div>
      )}

      <Suspense fallback={<div className="p-4 text-[12px] text-[var(--color-ink-faint)]">{t("Loading…")}</div>}>
        {section === "custom-mcp" && <CustomMcpPanel cp={cp} />}

        {section === "plugins" && <PluginsPanel cp={cp} />}

        {section === "permissions" && <PermissionsSection cp={cp} />}
        {section === "browser" && <BrowserSection cp={cp} />}

        {section === "gateway" && <GatewaySection cp={cp} />}

        {section === "invocations" && <InvocationsSection cp={cp} {...(invocationQuery !== undefined ? { initialQuery: invocationQuery } : {})} />}

        {section === "subagents" && <SubagentsSection cp={cp} />}

        {section === "connectors" && <ConnectorsPane extras={extras} />}

        {section === "skills" && <SkillsPane extras={extras} onComposePrompt={onComposePrompt} />}

        {(section === "general" || section === "appearance" || section === "conversation" || section === "search") && (
          <GeneralSection
            pane={section}
            cp={cp}
            state={extras.state}
            themePreference={themePreference}
            onTheme={onTheme}
            themeName={themeName}
            onThemeName={onThemeName}
            onLocale={onLocale}
            panelPosition={panelPosition}
            onPanelPosition={onPanelPosition}
            layout={layout}
            onLayout={onLayout}
            permissionMode={extras.permissionMode}
            setPermissionModeState={extras.setPermissionModeState}
            setNotice={extras.setNotice}
            lanAccess={extras.lanAccess}
            lanBusy={extras.lanBusy}
            toggleLanAccess={extras.toggleLanAccess}
            sandboxMode={extras.sandboxMode}
            sandboxStatus={extras.sandboxStatus}
            sandboxBusy={extras.sandboxBusy}
            changeSandboxMode={extras.changeSandboxMode}
            provisionSandboxNetwork={extras.provisionSandboxNetwork}
            updateInfo={extras.updateInfo}
            updateBusy={extras.updateBusy}
            applyUpdate={extras.applyUpdate}
            checkUpdate={extras.checkUpdate}
            imgGen={extras.imgGen}
            setImgGen={extras.setImgGen}
            saveImageGen={extras.saveImageGen}
            search={extras.search}
            setSearch={extras.setSearch}
            selectedEngine={extras.selectedEngine}
            saveWebSearch={extras.saveWebSearch}
            busy={extras.busy}
          />
        )}

        {section === "remote" && (
          <RemoteSection
            cp={cp}
            state={extras.state}
            pairCwds={extras.pairCwds}
            togglePairCwd={extras.togglePairCwd}
            busy={extras.busy}
            mintQr={extras.mintQr}
            qr={extras.qr}
            revokeAllRemote={extras.revokeAllRemote}
          />
        )}

        {section === "memory" && <MemorySection cp={cp} />}

        {section === "schedule" && (
          <ScheduleSection
            idleTitle={extras.idleTitle}
            setIdleTitle={extras.setIdleTitle}
            idlePrompt={extras.idlePrompt}
            setIdlePrompt={extras.setIdlePrompt}
            taskKind={extras.taskKind}
            setTaskKind={extras.setTaskKind}
            taskOnceAt={extras.taskOnceAt}
            setTaskOnceAt={extras.setTaskOnceAt}
            taskAt={extras.taskAt}
            setTaskAt={extras.setTaskAt}
            taskEvery={extras.taskEvery}
            setTaskEvery={extras.setTaskEvery}
            taskCron={extras.taskCron}
            setTaskCron={extras.setTaskCron}
            taskWeekdays={extras.taskWeekdays}
            setTaskWeekdays={extras.setTaskWeekdays}
            taskTimezone={extras.taskTimezone}
            setTaskTimezone={extras.setTaskTimezone}
            idleModelKey={extras.idleModelKey}
            setIdleModelKey={extras.setIdleModelKey}
            idleAgentMode={extras.idleAgentMode}
            setIdleAgentMode={extras.setIdleAgentMode}
            scheduleModels={extras.scheduleModels}
            editingTaskId={extras.editingTaskId}
            busy={extras.busy}
            saveEditIdle={extras.saveEditIdle}
            cancelEditIdle={extras.cancelEditIdle}
            addIdle={extras.addIdle}
            tasks={extras.tasks}
            beginEditIdle={extras.beginEditIdle}
            removeTask={extras.removeTask}
            togglePaused={extras.togglePaused}
          />
        )}
      </Suspense>
    </div>
  );
}

/**
 * Shared state, effects, and handlers for Settings extras panels.
 */

import type { PermissionMode } from "@codepilot/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../i18n.js";
import { loadPermissionMode } from "../../prefs.js";
import type { SearchEngineInfo } from "../../protocol/client.js";
import { describeError } from "../../protocol/client.js";
import { sandboxStatusWarning } from "../../sandboxStatus.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import { parseHeaderLines } from "./helpers.js";
import { type Connector, type ListTab, type ManagedSkill, PAGE_SIZE, type SettingsExtraSection } from "./types.js";
import { useEngineOps } from "./useEngineOps.js";

export type UseSettingsExtrasParams = {
  cp: Codepilot;
  section: SettingsExtraSection;
  onComposePrompt?: (text: string) => void;
};

function useSettingsSharedState() {
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<Connector | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [editCredentials, setEditCredentials] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();

  return {
    error,
    setError,
    busy,
    setBusy,
    notice,
    setNotice,
    selected,
    setSelected,
    values,
    setValues,
    editCredentials,
    setEditCredentials,
  };
}

type SettingsShared = ReturnType<typeof useSettingsSharedState>;

function useConnectorsSettings({ cp, shared }: { cp: Codepilot; shared: SettingsShared }) {
  const { client, state } = cp;
  const { setError, setBusy, setNotice, selected, setSelected, values, setValues, setEditCredentials } = shared;
  const [connectors, setConnectors] = useState<Connector[]>([]);
  const [connectorsTotal, setConnectorsTotal] = useState(0);
  const [connectorTab, setConnectorTab] = useState<ListTab>("all");
  const [connectorQuery, setConnectorQuery] = useState("");
  const [connectorQueryDraft, setConnectorQueryDraft] = useState("");

  const loadConnectors = useCallback(
    async (opts?: { offset?: number }) => {
      if (state.connection !== "connected") return;
      try {
        const offset = opts?.offset ?? 0;
        const page = await client.listConnectors({
          q: connectorQuery || undefined,
          tab: connectorTab,
          offset,
          limit: PAGE_SIZE,
        });
        const items = page.connectors as Connector[];
        setConnectors((prev) => (offset > 0 ? [...prev, ...items] : items));
        setConnectorsTotal(page.total);
        setError(undefined);
      } catch (err) {
        setError(describeError(err));
      }
    },
    [client, state.connection, connectorQuery, connectorTab, setError],
  );

  const saveConnector = async (): Promise<void> => {
    if (!selected) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const r = selected.status.installed ? await client.updateConnector(selected.id, values) : await client.installConnector(selected.id, values);
      setNotice(r.message);
      setSelected(null);
      setValues({});
      setEditCredentials(false);
      await loadConnectors();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleConnector = async (c: Connector, enabled: boolean): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    try {
      const r = await client.setConnectorEnabled(c.id, enabled);
      setNotice(r.message);
      await loadConnectors();
      if (selected?.id === c.id) {
        setSelected((prev) =>
          prev
            ? {
                ...prev,
                status: { ...prev.status, enabled },
              }
            : null,
        );
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return {
    connectors,
    connectorsTotal,
    connectorTab,
    setConnectorTab,
    connectorQueryDraft,
    setConnectorQueryDraft,
    setConnectorQuery,
    loadConnectors,
    saveConnector,
    toggleConnector,
  };
}

function useSkillsCatalog({ cp, shared, onComposePrompt }: { cp: Codepilot; shared: SettingsShared; onComposePrompt?: (text: string) => void }) {
  const { client, state } = cp;
  const { setError, setBusy, setNotice } = shared;
  const [skills, setSkills] = useState<ManagedSkill[]>([]);
  const [skillsTotal, setSkillsTotal] = useState(0);
  const [skillTab, setSkillTab] = useState<ListTab>("all");
  const [skillQuery, setSkillQuery] = useState("");
  const [skillQueryDraft, setSkillQueryDraft] = useState("");
  const [skillSourceDraft, setSkillSourceDraft] = useState("");
  const skillFileRef = useRef<HTMLInputElement>(null);

  const loadSkills = useCallback(
    async (opts?: { offset?: number }) => {
      if (state.connection !== "connected") return;
      try {
        const offset = opts?.offset ?? 0;
        const page = await client.listSkills({
          q: skillQuery || undefined,
          tab: skillTab,
          offset,
          limit: PAGE_SIZE,
        });
        setSkills((prev) => (offset > 0 ? [...prev, ...page.skills] : page.skills));
        setSkillsTotal(page.total);
        setError(undefined);
      } catch (err) {
        setError(describeError(err));
      }
    },
    [client, state.connection, skillQuery, skillTab, setError],
  );

  const toggleSkill = async (sk: ManagedSkill, enabled: boolean): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    try {
      const r = await client.setSkillEnabled(sk.name, enabled);
      setNotice(r.message);
      await loadSkills();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const installSkill = async (sk: ManagedSkill): Promise<void> => {
    if (!sk.connectorId) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const r = await client.installSkill(sk.connectorId);
      setNotice(r.message);
      await loadSkills();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const startCreateViaSkillCreator = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const { prompt } = await client.skillCreatorPrompt();
      onComposePrompt?.(prompt);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const uploadSkillArchive = async (file: File): Promise<void> => {
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const dataBase64 = btoa(binary);
      const r = await client.installSkillArchive(file.name, dataBase64);
      setNotice(r.message);
      await loadSkills();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const installSkillFromSource = async (): Promise<void> => {
    const source = skillSourceDraft.trim();
    if (!source) return;
    setBusy(true);
    setNotice(undefined);
    setError(undefined);
    try {
      const r = await client.installSkillSource(source);
      setNotice(r.message);
      setSkillSourceDraft("");
      await loadSkills();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return {
    skills,
    skillsTotal,
    skillTab,
    setSkillTab,
    skillQueryDraft,
    setSkillQueryDraft,
    setSkillQuery,
    skillSourceDraft,
    setSkillSourceDraft,
    skillFileRef,
    loadSkills,
    toggleSkill,
    installSkill,
    startCreateViaSkillCreator,
    uploadSkillArchive,
    installSkillFromSource,
  };
}

function useSkillsEditor({ cp, shared, loadSkills }: { cp: Codepilot; shared: SettingsShared; loadSkills: () => Promise<void> }) {
  const { client } = cp;
  const { setError, setBusy, setNotice } = shared;
  const [editingSkill, setEditingSkill] = useState<string | null>(null);
  const [skillMarkdown, setSkillMarkdown] = useState("");
  const [skillEditHint, setSkillEditHint] = useState<string | undefined>();
  const [skillFiles, setSkillFiles] = useState<string[]>(["SKILL.md"]);
  const [skillActiveFile, setSkillActiveFile] = useState("SKILL.md");
  const [newSkillFilePath, setNewSkillFilePath] = useState("");
  const [addingSkillFile, setAddingSkillFile] = useState(false);

  const openEditSkill = async (sk: ManagedSkill): Promise<void> => {
    if (sk.state !== "installed") return;
    setBusy(true);
    setError(undefined);
    try {
      const c = await client.getSkillContent(sk.name);
      const files = c.files?.length ? c.files : ["SKILL.md"];
      setEditingSkill(sk.name);
      setSkillFiles(files);
      setSkillActiveFile("SKILL.md");
      setSkillMarkdown(c.markdown);
      setSkillEditHint(c.readOnlySource ? t("Builtin skill — saving creates a user copy you can edit.") : (c.rootDir ?? c.path));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const switchSkillFile = async (relativePath: string): Promise<void> => {
    if (!editingSkill || relativePath === skillActiveFile) return;
    setBusy(true);
    setError(undefined);
    try {
      const f = await client.getSkillFile(editingSkill, relativePath);
      setSkillActiveFile(f.relativePath);
      setSkillMarkdown(f.content);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const refreshSkillFiles = async (skillName: string): Promise<void> => {
    try {
      const c = await client.getSkillContent(skillName);
      setSkillFiles(c.files?.length ? c.files : ["SKILL.md"]);
      setSkillEditHint(c.rootDir ?? c.path);
    } catch {
      /* keep current list */
    }
  };

  const addSkillFile = async (): Promise<void> => {
    if (!editingSkill) return;
    const rel = newSkillFilePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel === "SKILL.md") {
      setError(t("Enter a relative path such as templates/example.md"));
      return;
    }
    if (rel.includes("..") || rel.split("/").some((p) => p === "" || p === ".")) {
      setError(t("Invalid file path"));
      return;
    }
    if (skillFiles.includes(rel)) {
      setAddingSkillFile(false);
      setNewSkillFilePath("");
      await switchSkillFile(rel);
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      // Persist current buffer first so switching does not lose edits.
      if (skillActiveFile === "SKILL.md") {
        await client.saveSkillContent(editingSkill, skillMarkdown);
      } else {
        await client.saveSkillFile(editingSkill, skillActiveFile, skillMarkdown);
      }
      const starter = rel.endsWith(".md") ? `# ${rel.split("/").pop()?.replace(/\.md$/i, "") ?? "template"}\n\n` : "";
      const r = await client.saveSkillFile(editingSkill, rel, starter);
      setNotice(r.message);
      setSkillFiles((prev) =>
        prev.includes(rel)
          ? prev
          : [...prev, rel].sort((a, b) => {
              if (a === "SKILL.md") return -1;
              if (b === "SKILL.md") return 1;
              return a.localeCompare(b);
            }),
      );
      setSkillActiveFile(rel);
      setSkillMarkdown(starter);
      setNewSkillFilePath("");
      setAddingSkillFile(false);
      await refreshSkillFiles(editingSkill);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const saveEditSkill = async (): Promise<void> => {
    if (!editingSkill) return;
    setBusy(true);
    setNotice(undefined);
    try {
      const r =
        skillActiveFile === "SKILL.md"
          ? await client.saveSkillContent(editingSkill, skillMarkdown)
          : await client.saveSkillFile(editingSkill, skillActiveFile, skillMarkdown);
      setNotice(r.message);
      await refreshSkillFiles(editingSkill);
      await loadSkills();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return {
    editingSkill,
    setEditingSkill,
    skillMarkdown,
    setSkillMarkdown,
    skillEditHint,
    skillFiles,
    setSkillFiles,
    skillActiveFile,
    setSkillActiveFile,
    newSkillFilePath,
    setNewSkillFilePath,
    addingSkillFile,
    setAddingSkillFile,
    openEditSkill,
    switchSkillFile,
    addSkillFile,
    saveEditSkill,
  };
}

function useImageGenSettings({ cp, shared }: { cp: Codepilot; shared: SettingsShared }) {
  const { client } = cp;
  const { setError, setBusy, setNotice } = shared;
  const [imgGen, setImgGen] = useState<{
    baseURL: string;
    apiKey: string;
    model: string;
    enabled: boolean;
    hasApiKey: boolean;
  }>({
    baseURL: "",
    apiKey: "",
    model: "",
    enabled: true,
    hasApiKey: false,
  });

  const saveImageGen = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      const r = await client.setImageGen({
        baseURL: imgGen.baseURL.trim(),
        // Empty string = keep existing key (server preserves it).
        apiKey: imgGen.apiKey,
        model: imgGen.model.trim(),
        enabled: imgGen.enabled,
      });
      setImgGen((prev) => ({
        ...prev,
        apiKey: "",
        hasApiKey: r.imageGen.hasApiKey,
        baseURL: r.imageGen.baseURL ?? prev.baseURL,
        model: r.imageGen.model ?? prev.model,
        enabled: r.imageGen.enabled,
      }));
      setNotice(t("Image generation settings saved — applies on next session."));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return { imgGen, setImgGen, saveImageGen };
}

function useWebSearchSettings({ cp, shared }: { cp: Codepilot; shared: SettingsShared }) {
  const { client } = cp;
  const { setError, setBusy, setNotice } = shared;
  // Web search: catalog pick (`choice` = auto / builtin:id / engine id / duckduckgo / "__custom__"),
  // apiKey + env for `${VAR}` fills, and an editable custom template draft.
  const [search, setSearch] = useState<{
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
  }>({
    engines: [],
    choice: "__auto__",
    apiKey: "",
    hasApiKey: false,
    customUrl: "",
    env: {},
    customDraft: {
      method: "GET",
      url: "",
      headersText: "",
      body: "",
      resultsPath: "",
      titleField: "title",
      urlField: "url",
      snippetField: "snippet",
    },
  });

  // The currently selected catalog engine (if the choice is a catalog id).
  const selectedEngine = search.engines.find((e) => e.id === search.choice);

  const saveWebSearch = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      let patch: Parameters<typeof client.setWebSearch>[0];
      if (search.choice === "__auto__") {
        patch = { provider: null };
      } else if (search.choice === "duckduckgo") {
        patch = { provider: "duckduckgo" };
      } else if (search.choice.startsWith("builtin:")) {
        patch = {
          provider: search.choice.slice("builtin:".length) as "exa" | "tavily" | "parallel" | "firecrawl",
          apiKey: search.apiKey,
        };
      } else if (search.choice === "__custom__") {
        const headers = parseHeaderLines(search.customDraft.headersText);
        const url = search.customDraft.url.trim();
        if (!url) throw new Error(t("Custom search URL is required"));
        patch = {
          provider: "custom",
          engineId: null,
          apiKey: search.apiKey,
          env: Object.keys(search.env).length > 0 ? search.env : null,
          custom: {
            method: search.customDraft.method,
            url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            ...(search.customDraft.body.trim() ? { body: search.customDraft.body } : {}),
            ...(search.customDraft.resultsPath.trim() ? { resultsPath: search.customDraft.resultsPath.trim() } : {}),
            fields: {
              title: search.customDraft.titleField.trim() || "title",
              url: search.customDraft.urlField.trim() || "url",
              snippet: search.customDraft.snippetField.trim() || "snippet",
            },
          },
        };
      } else if (selectedEngine) {
        // Catalog engine → write its template as the custom backend; apiKey
        // fills the engine's keyEnvVar, and `env` fills any other ${VAR}s
        // (e.g. SEARXNG_URL).
        patch = {
          provider: "custom",
          engineId: selectedEngine.id,
          apiKey: search.apiKey,
          env: Object.keys(search.env).length > 0 ? search.env : null,
          custom: selectedEngine.template,
        };
      } else {
        patch = {
          provider: search.choice as "exa" | "tavily" | "parallel" | "firecrawl" | "brave" | "serper" | "google",
          apiKey: search.apiKey,
        };
      }
      const r = await client.setWebSearch(patch);
      setSearch((prev) => ({
        ...prev,
        apiKey: "",
        hasApiKey: r.webSearch.hasApiKey,
        customUrl: r.webSearch.customUrl ?? prev.customUrl,
        env: { ...(r.webSearch.env ?? {}) },
        customDraft:
          r.webSearch.custom != null
            ? {
                method: r.webSearch.custom.method === "POST" ? "POST" : "GET",
                url: r.webSearch.custom.url ?? "",
                headersText: r.webSearch.custom.headers
                  ? Object.entries(r.webSearch.custom.headers)
                      .map(([k, v]) => `${k}: ${v}`)
                      .join("\n")
                  : "",
                body: r.webSearch.custom.body ?? "",
                resultsPath: r.webSearch.custom.resultsPath ?? "",
                titleField: r.webSearch.custom.fields?.title ?? "title",
                urlField: r.webSearch.custom.fields?.url ?? "url",
                snippetField: r.webSearch.custom.fields?.snippet ?? "snippet",
              }
            : prev.customDraft,
      }));
      setNotice(t("Search settings saved — applies on next session."));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return { search, setSearch, selectedEngine, saveWebSearch };
}

function useSandboxLanSettings({ cp, shared }: { cp: Codepilot; shared: SettingsShared }) {
  const { client, state } = cp;
  const { setError, setNotice } = shared;
  // Desktop-only: whether the shared engine binds the LAN so a phone can reach
  // it. `null` = unknown / not the desktop surface (hides the toggle).
  const [lanAccess, setLanAccess] = useState<boolean | null>(null);
  const [lanBusy, setLanBusy] = useState(false);
  // OS sandbox mode for tool execution (bash / file writes); `null` while
  // loading. Changing it persists to the user config and hot-applies to the
  // active session.
  const [sandboxMode, setSandboxMode] = useState<"off" | "workspace-write" | "read-only" | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<import("../../protocol/clientTypes.js").SandboxStatusInfo | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState(false);

  const toggleLanAccess = async (next: boolean): Promise<void> => {
    const setter = window.codepilotDesktop?.setLanAccess;
    if (!setter) return;
    setLanBusy(true);
    setError(undefined);
    try {
      const applied = await setter(next);
      setLanAccess(applied);
      setNotice(
        applied
          ? t("LAN access on — the engine restarted. Generate a fresh QR to pair your phone.")
          : t("LAN access off — the engine now accepts loopback connections only."),
      );
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLanBusy(false);
    }
  };

  const changeSandboxMode = async (next: "off" | "workspace-write" | "read-only"): Promise<void> => {
    setSandboxBusy(true);
    setError(undefined);
    setNotice(undefined);
    const prev = sandboxMode;
    setSandboxMode(next); // optimistic
    try {
      const r = await client.setSandbox({
        mode: next,
        sessionId: state.sessionId || undefined,
      });
      setSandboxMode(r.sandbox.mode);
      setSandboxStatus(r.sandbox);
      if (next === "off") {
        setNotice(t("Sandbox OFF — tool commands and file writes run WITHOUT OS confinement. Only use on trusted machines."));
      } else {
        const applied =
          next === "read-only"
            ? t("Sandbox set to read-only — the agent cannot write files or run mutating commands.")
            : t("Sandbox set to workspace-write — writes are confined to the workspace.");
        const warning = sandboxStatusWarning(r.sandbox);
        const hint = r.sandbox.reason?.hint;
        setNotice([applied, warning, hint].filter(Boolean).join(" "));
      }
    } catch (err) {
      setSandboxMode(prev); // revert on failure
      setError(describeError(err));
    } finally {
      setSandboxBusy(false);
    }
  };

  const provisionSandboxNetwork = async (): Promise<void> => {
    setSandboxBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const r = await client.provisionSandboxNetwork();
      if (!r.ok) {
        setError(r.message);
      } else {
        setNotice(t("Sandbox network provisioning complete."));
      }
      const cfg = await client.getConfig();
      if (cfg.sandbox) {
        setSandboxMode(cfg.sandbox.mode);
        setSandboxStatus(cfg.sandbox);
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSandboxBusy(false);
    }
  };

  return {
    api: {
      lanAccess,
      lanBusy,
      toggleLanAccess,
      sandboxMode,
      sandboxStatus,
      sandboxBusy,
      changeSandboxMode,
      provisionSandboxNetwork,
    },
    setLanAccess,
    setSandboxMode,
    setSandboxStatus,
  };
}

export function useSettingsExtras({ cp, section, onComposePrompt }: UseSettingsExtrasParams) {
  const { client, state } = cp;
  const shared = useSettingsSharedState();
  const { setBusy, ...sharedApi } = shared;
  const { reloadSchedule, ...engineApi } = useEngineOps({
    cp,
    section,
    setBusy,
    setError: shared.setError,
    setNotice: shared.setNotice,
  });
  const connectors = useConnectorsSettings({ cp, shared });
  const skillsCatalog = useSkillsCatalog({ cp, shared, onComposePrompt });
  const skillsEditor = useSkillsEditor({
    cp,
    shared,
    loadSkills: skillsCatalog.loadSkills,
  });
  const imageGen = useImageGenSettings({ cp, shared });
  const webSearch = useWebSearchSettings({ cp, shared });
  const sandboxLan = useSandboxLanSettings({ cp, shared });
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(() => loadPermissionMode() ?? "auto");

  const { loadConnectors } = connectors;
  const { loadSkills } = skillsCatalog;
  const { setImgGen } = imageGen;
  const { setSearch } = webSearch;
  const { setLanAccess, setSandboxMode, setSandboxStatus } = sandboxLan;

  const reload = useCallback(async () => {
    if (state.connection !== "connected") return;
    try {
      if (section === "connectors") {
        await loadConnectors();
      } else if (section === "skills") {
        await loadSkills();
      } else if (section === "schedule") {
        await reloadSchedule();
      }
      shared.setError(undefined);
    } catch (err) {
      shared.setError(describeError(err));
    }
  }, [state.connection, section, loadConnectors, loadSkills, reloadSchedule, shared.setError]);

  useEffect(() => {
    if (section === "connectors") void loadConnectors();
    else if (section === "skills") void loadSkills();
    else if (section === "schedule") void reload();
    else if ((section === "general" || section === "conversation" || section === "search") && state.connection === "connected") {
      void client
        .getConfig()
        .then((cfg) => {
          if (cfg.imageGen) {
            setImgGen((prev) => ({
              ...prev,
              baseURL: cfg.imageGen?.baseURL ?? "",
              model: cfg.imageGen?.model ?? "",
              enabled: cfg.imageGen?.enabled !== false,
              hasApiKey: !!cfg.imageGen?.hasApiKey,
              apiKey: "",
            }));
          }
          if (cfg.webSearch) {
            const ws = cfg.webSearch;
            const engines = ws.engines ?? [];
            // Prefer stored engineId; else match catalog by URL; else free-form custom.
            let choice = ws.provider ? (["exa", "tavily", "parallel", "firecrawl"].includes(ws.provider) ? `builtin:${ws.provider}` : ws.provider) : "__auto__";
            if (ws.provider === "custom") {
              if (ws.engineId && engines.some((e) => e.id === ws.engineId)) {
                choice = ws.engineId;
              } else if (ws.customUrl) {
                const match = engines.find((e) => e.template.url === ws.customUrl);
                choice = match?.id ?? "__custom__";
              } else {
                choice = "__custom__";
              }
            }
            const c = ws.custom;
            const headersText = c?.headers
              ? Object.entries(c.headers)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join("\n")
              : "";
            setSearch({
              engines,
              choice,
              apiKey: "",
              hasApiKey: !!ws.hasApiKey,
              customUrl: ws.customUrl ?? "",
              env: { ...(ws.env ?? {}) },
              customDraft: {
                method: c?.method === "POST" ? "POST" : "GET",
                url: c?.url ?? "",
                headersText,
                body: c?.body ?? "",
                resultsPath: c?.resultsPath ?? "",
                titleField: c?.fields?.title ?? "title",
                urlField: c?.fields?.url ?? "url",
                snippetField: c?.fields?.snippet ?? "snippet",
              },
            });
          }
          setSandboxMode(cfg.sandbox?.mode ?? "workspace-write");
          setSandboxStatus(cfg.sandbox ?? null);
          if (loadPermissionMode() === undefined && cfg.permissionMode) {
            setPermissionModeState(cfg.permissionMode);
          }
        })
        .catch(() => {});
    }
  }, [section, state.connection, reload, loadSkills, loadConnectors, client.getConfig, setImgGen, setSandboxStatus, setSandboxMode, setSearch]);

  // Notices are section-local; clear when switching tabs so QR tips don't leak.
  useEffect(() => {
    shared.setNotice(undefined);
    shared.setError(undefined);
    shared.setSelected(null);
    shared.setEditCredentials(false);
    shared.setValues({});
  }, [shared.setNotice, shared.setSelected, shared.setValues, shared.setError, shared.setEditCredentials]);

  // Load the current LAN-access preference from the desktop host (if any).
  useEffect(() => {
    if (section !== "general") return;
    const getter = window.codepilotDesktop?.getLanAccess;
    if (!getter) {
      setLanAccess(null);
      return;
    }
    void getter()
      .then((v) => setLanAccess(v))
      .catch(() => setLanAccess(null));
  }, [section, setLanAccess]);

  return {
    state,
    ...sharedApi,
    ...engineApi,
    ...connectors,
    ...skillsCatalog,
    ...skillsEditor,
    ...imageGen,
    ...webSearch,
    ...sandboxLan.api,
    permissionMode,
    setPermissionModeState,
  };
}

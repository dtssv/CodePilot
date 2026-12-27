// Models settings section: endpoint list/chooser, per-endpoint editor (auth,
// headers, model catalog with capabilities), and the engine-update footer.
// The hook owns all state; the component is a pure render of the hook object
// plus layout props.
import { useCallback, useEffect, useMemo, useState } from "react";

import type { Codepilot } from "../../state/useCodepilot.js";
import type {
  ConfigProviderPreset,
  ConfigSnapshot,
  CopilotAuthSnapshot,
  ModelCapabilities,
  ModelModality,
  ProviderTemplateInfo,
  RemoteModelInfo,
} from "../../protocol/client.js";
import { describeError } from "../../protocol/client.js";
import { t } from "../../i18n.js";
import type { DraftMode, EngineUpdateRow, HeaderRow, WireProtocol } from "./panelTypes.js";
import {
  DEFAULT_MAX_OUTPUT,
  apiStyleFromWire,
  buildEndpointRows,
  clampContext,
  defaultCaps,
  headersToRows,
  isLocalBaseURL,
  mergeCustomTemplates,
  mergeRemoteCaps,
  nextEndpointId,
  providerFromWire,
  reconcileRemoteSelection,
  rowsToHeaders,
  templateForEndpoint,
  templateLabel,
  wireFromSaved,
} from "./panelHelpers.js";
import { safeExternalUrl } from "../../state/safeUrl.js";

/** Provider + model settings drawer — endpoints are independent of vendor templates. */

export type ModelsSectionApi = ReturnType<typeof useModelsSection>;

function customProviderSpec(kind: WireProtocol): {
  base: string;
  label: string;
} {
  const base =
    kind === "openai-responses" ? "custom-openai-responses" : kind === "gemini" ? "custom-gemini" : kind === "anthropic" ? "custom-anthropic" : "custom-openai";
  const labels: Record<WireProtocol, string> = {
    "openai-chat": t("Custom (OpenAI Chat Completions)"),
    "openai-responses": t("Custom (OpenAI Responses)"),
    anthropic: t("Custom (Anthropic Messages)"),
    gemini: t("Custom (Google Gemini)"),
    copilot: t("GitHub Copilot"),
    azure: t("Azure OpenAI"),
  };
  return { base, label: labels[kind] };
}

function buildProviderPreset(input: {
  protocol: ConfigProviderPreset["provider"];
  displayName: string;
  resolvedBase: string;
  apiKey: string;
  defaultModel: string;
  smallModel: string;
  enabled: string[];
  modelCapabilities: Record<string, ModelCapabilities>;
  wire: WireProtocol;
  headerRows: HeaderRow[];
  templateDisplayName: string | undefined;
  id: string;
}): ConfigProviderPreset {
  const style = apiStyleFromWire(input.wire);
  return {
    provider: input.protocol,
    displayName: input.displayName.trim() || input.templateDisplayName || input.id,
    baseURL: input.resolvedBase || undefined,
    apiKey: input.apiKey.trim() || undefined,
    model: input.defaultModel.trim() || input.enabled[0],
    smallModel: input.smallModel.trim() || undefined,
    models: input.enabled,
    modelCapabilities: input.modelCapabilities,
    ...(style ? { apiStyle: style } : {}),
    headers: rowsToHeaders(input.headerRows),
  };
}

function useModelsCore(cp: Codepilot, open: boolean) {
  const { state, client } = cp;
  const [snap, setSnap] = useState<ConfigSnapshot | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<DraftMode | null>(null);
  const [chooserOpen, setChooserOpen] = useState(false);

  const rows = useMemo(() => buildEndpointRows(snap), [snap]);
  const editing = draft?.kind === "edit" ? rows.find((r) => r.id === draft.id) : null;

  const reload = useCallback(async () => {
    if (state.connection !== "connected") return;
    try {
      const next = await client.getConfig(state.cwd || undefined);
      setSnap(next);
      setError(undefined);
      return next;
    } catch (err) {
      setError(describeError(err));
      return null;
    }
  }, [client, state.connection, state.cwd]);

  useEffect(() => {
    if (!open) return;
    void reload().then((next) => {
      if (!next) return;
      const ids = Object.keys(next.providers);
      const active = next.active.providerId;
      if (active && next.providers[active]) {
        setDraft({ kind: "edit", id: active });
      } else if (ids[0]) {
        setDraft({ kind: "edit", id: ids[0] });
      } else {
        setDraft(null);
        setChooserOpen(true);
      }
    });
  }, [open, reload]);

  return {
    snap,
    setSnap,
    error,
    setError,
    busy,
    setBusy,
    draft,
    setDraft,
    chooserOpen,
    setChooserOpen,
    rows,
    editing,
    reload,
  };
}

type ModelsCore = ReturnType<typeof useModelsCore>;

function useModelsEditor({ core }: { core: ModelsCore }) {
  const { snap, draft, editing, setChooserOpen } = core;
  const [apiKey, setApiKey] = useState("");
  const [baseURL, setBaseURL] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [endpointId, setEndpointId] = useState("");
  const [wire, setWire] = useState<WireProtocol>("openai-chat");
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([]);
  const [showBaseURL, setShowBaseURL] = useState(true);
  const [enabled, setEnabled] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState("");
  const [smallModel, setSmallModel] = useState("");
  const [remote, setRemote] = useState<RemoteModelInfo[] | null>(null);
  const [caps, setCaps] = useState<Record<string, ModelCapabilities>>({});
  /** Model ids whose context/modality panel is expanded (collapsed by default). */
  const [expandedModels, setExpandedModels] = useState<Set<string>>(() => new Set());
  const [fetching, setFetching] = useState(false);

  const protocol = providerFromWire(wire);

  // Load editor fields when the draft target changes.
  useEffect(() => {
    if (!draft) return;
    setRemote(null);
    setApiKey("");
    setChooserOpen(false);
    setExpandedModels(new Set());
    if (draft.kind === "add") {
      setEndpointId(draft.id);
      const tmpl = draft.fromTemplate && snap ? snap.templates.find((t) => t.id === draft.fromTemplate) : undefined;
      setWire(wireFromSaved(draft.provider, tmpl?.apiStyle ?? (draft.provider === "openai" ? "chat" : undefined)));
      setDisplayName(draft.displayName);
      setBaseURL(draft.baseURL);
      setShowBaseURL(draft.showBaseURL);
      setHeaderRows([]);
      setEnabled([]);
      setDefaultModel("");
      setSmallModel("");
      setCaps({});
      return;
    }
    if (!snap) return;
    const saved = snap.providers[draft.id];
    if (!saved) return;
    const tmpl = templateForEndpoint(snap, draft.id, saved);
    setEndpointId(draft.id);
    setWire(wireFromSaved(saved.provider, saved.apiStyle ?? tmpl?.apiStyle));
    setDisplayName(saved.displayName ?? tmpl?.displayName ?? draft.id);
    const needsBase = !tmpl || !!tmpl.requiresBaseURL;
    setShowBaseURL(needsBase);
    setBaseURL(saved.baseURL ?? tmpl?.baseURL ?? "");
    setHeaderRows(headersToRows(saved.headers));
    const models = saved.models?.length ? [...saved.models] : [];
    setEnabled(models);
    setDefaultModel(saved.model ?? "");
    setSmallModel(saved.smallModel ?? "");
    const nextCaps: Record<string, ModelCapabilities> = {};
    for (const [mid, c] of Object.entries(saved.modelCapabilities ?? {})) {
      nextCaps[mid] = {
        ...c,
        maxOutputTokens: c.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
      };
    }
    for (const m of models) {
      if (!nextCaps[m]) nextCaps[m] = defaultCaps(m);
    }
    setCaps(nextCaps);
  }, [draft, snap, setChooserOpen]);

  const effectiveBaseURL = (): string => {
    if (showBaseURL) return baseURL.trim();
    if (draft?.kind === "add" && draft.baseURL) return draft.baseURL;
    if (editing?.baseURL) return editing.baseURL;
    if (draft?.kind === "add" && draft.fromTemplate) {
      return snap?.templates.find((t) => t.id === draft.fromTemplate)?.baseURL ?? "";
    }
    if (editing && snap) {
      return templateForEndpoint(snap, editing.id, editing.saved)?.baseURL ?? "";
    }
    return "";
  };

  const ensureCaps = (id: string): ModelCapabilities => {
    const existing = caps[id];
    if (existing) return existing;
    const fromRemote = remote?.find((m) => m.id === id);
    return defaultCaps(id, fromRemote);
  };

  const toggleModel = (id: string): void => {
    if (enabled.includes(id)) {
      setEnabled(enabled.filter((m) => m !== id));
      return;
    }
    setEnabled([...enabled, id]);
    if (!caps[id]) {
      setCaps({
        ...caps,
        [id]: defaultCaps(
          id,
          remote?.find((r) => r.id === id),
        ),
      });
    }
  };

  const setModelContext = (id: string, value: number): void => {
    setCaps((prev) => {
      const cur = prev[id] ?? ensureCaps(id);
      return {
        ...prev,
        [id]: {
          ...cur,
          contextWindow: clampContext(value, cur.contextWindowMax),
        },
      };
    });
  };

  const setModelMaxOutput = (id: string, value: number): void => {
    const n = Math.floor(value);
    setCaps((prev) => {
      const cur = prev[id] ?? ensureCaps(id);
      return {
        ...prev,
        [id]: {
          ...cur,
          maxOutputTokens: Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_OUTPUT,
        },
      };
    });
  };

  const toggleModality = (id: string, modality: ModelModality): void => {
    if (modality === "text") return;
    setCaps((prev) => {
      const cur = prev[id] ?? ensureCaps(id);
      const has = cur.modalities.includes(modality);
      const modalities = has ? cur.modalities.filter((m) => m !== modality) : [...cur.modalities, modality];
      if (!modalities.includes("text")) modalities.unshift("text");
      return { ...prev, [id]: { ...cur, modalities } };
    });
  };

  const toggleExpanded = (id: string): void => {
    setExpandedModels((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return {
    apiKey,
    setApiKey,
    baseURL,
    setBaseURL,
    displayName,
    setDisplayName,
    endpointId,
    setEndpointId,
    wire,
    setWire,
    headerRows,
    setHeaderRows,
    showBaseURL,
    setShowBaseURL,
    enabled,
    setEnabled,
    defaultModel,
    setDefaultModel,
    smallModel,
    setSmallModel,
    remote,
    setRemote,
    caps,
    setCaps,
    expandedModels,
    setExpandedModels,
    fetching,
    setFetching,
    protocol,
    effectiveBaseURL,
    ensureCaps,
    toggleModel,
    setModelContext,
    setModelMaxOutput,
    toggleModality,
    toggleExpanded,
  };
}

type ModelsEditor = ReturnType<typeof useModelsEditor>;

function useModelsActions({ cp, core, editor }: { cp: Codepilot; core: ModelsCore; editor: ModelsEditor }) {
  const { client } = cp;
  const { snap, draft, setDraft, reload, editing, setError, setBusy } = core;
  const {
    protocol,
    apiKey,
    baseURL,
    displayName,
    endpointId,
    wire,
    headerRows,
    showBaseURL,
    enabled,
    defaultModel,
    smallModel,
    caps,
    setApiKey,
    setWire,
    setEnabled,
    setDefaultModel,
    setSmallModel,
    setRemote,
    setCaps,
    setFetching,
    effectiveBaseURL,
    ensureCaps,
  } = editor;

  const beginFromTemplate = (tmpl: ProviderTemplateInfo): void => {
    const existing = snap ? Object.keys(snap.providers) : [];
    const id = nextEndpointId(tmpl.id, existing);
    const needsBase = !!tmpl.requiresBaseURL;
    const label = templateLabel(tmpl);
    setDraft({
      kind: "add",
      id,
      provider: tmpl.provider,
      displayName: existing.includes(tmpl.id) || existing.some((x) => x.startsWith(`${tmpl.id}-`)) ? `${label} (${id})` : label,
      baseURL: tmpl.baseURL ?? "",
      showBaseURL: needsBase,
      fromTemplate: tmpl.id,
    });
    setWire(wireFromSaved(tmpl.provider, tmpl.apiStyle));
  };

  const beginCustom = (kind: WireProtocol): void => {
    const existing = snap ? Object.keys(snap.providers) : [];
    const provider = providerFromWire(kind);
    const { base, label } = customProviderSpec(kind);
    const id = nextEndpointId(base, existing);
    setDraft({
      kind: "add",
      id,
      provider,
      displayName: label,
      baseURL: "",
      showBaseURL: true,
      fromTemplate: base,
    });
    setWire(kind);
  };

  const fetchModels = async (): Promise<void> => {
    const key = apiKey.trim();
    const hasSavedKey = !!editing?.saved.hasApiKey;
    const base = effectiveBaseURL();
    const local = isLocalBaseURL(base);
    if (!key && !hasSavedKey && !local && protocol !== "copilot") {
      setError(t("Enter an API key before fetching models"));
      return;
    }
    if (showBaseURL && !base) {
      setError(t("baseURL is required for custom providers"));
      return;
    }
    setFetching(true);
    setError(undefined);
    try {
      const models = await client.listRemoteModels({
        providerId: draft?.kind === "edit" ? draft.id : undefined,
        provider: protocol,
        baseURL: base || undefined,
        apiKey: key || undefined,
        headers: rowsToHeaders(headerRows),
      });
      setRemote(models);
      const selection = reconcileRemoteSelection(enabled, defaultModel, smallModel, models);
      setEnabled(selection.enabled);
      setDefaultModel(selection.defaultModel);
      setSmallModel(selection.smallModel);
      setCaps((prev) => mergeRemoteCaps(prev, models));
      if (models.length === 0) {
        setError(t("No models returned — check baseURL / apiKey"));
      }
    } catch (err) {
      setError(describeError(err));
      setRemote(null);
    } finally {
      setFetching(false);
    }
  };

  const save = async (): Promise<void> => {
    const id = (draft?.kind === "add" ? endpointId.trim() : draft?.id)?.trim();
    if (!id) {
      setError(t("Provider id is required"));
      return;
    }
    if (showBaseURL && !baseURL.trim()) {
      setError(t("baseURL is required for custom providers"));
      return;
    }
    if (enabled.length === 0) {
      setError(t("Select at least one model"));
      return;
    }
    const tmpl =
      draft?.kind === "add"
        ? snap?.templates.find((t) => t.id === draft.fromTemplate)
        : editing
          ? templateForEndpoint(snap!, editing.id, editing.saved)
          : snap?.templates.find((t) => t.id === id);
    const resolvedBase = showBaseURL ? baseURL.trim() : (tmpl?.baseURL ?? effectiveBaseURL());
    const modelCapabilities: Record<string, ModelCapabilities> = {};
    for (const modelId of enabled) {
      modelCapabilities[modelId] = caps[modelId] ?? ensureCaps(modelId);
    }
    const preset = buildProviderPreset({
      protocol,
      displayName,
      resolvedBase,
      apiKey,
      defaultModel,
      smallModel,
      enabled,
      modelCapabilities,
      wire,
      headerRows,
      templateDisplayName: tmpl?.displayName,
      id,
    });
    setBusy(true);
    try {
      await client.upsertProvider(id, preset);
      await reload();
      setDraft({ kind: "edit", id });
      setApiKey("");
      setRemote(null);
      cp.notify(t("Provider saved"));
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return { beginFromTemplate, beginCustom, fetchModels, save };
}

function useModelsProviderLifecycle({ cp, core }: { cp: Codepilot; core: ModelsCore }) {
  const { client, state } = cp;
  const { setDraft, reload, editing, setError, setBusy } = core;

  const setDefault = async (): Promise<void> => {
    if (!editing?.saved) {
      setError(t("Save the provider before setting it as default"));
      return;
    }
    setBusy(true);
    try {
      await client.setActiveProvider(editing.id, {
        model: editing.saved.model,
        sessionId: state.sessionId,
        persist: true,
      });
      await reload();
      cp.notify(`${t("Default")} → ${editing.displayName}`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (!editing) return;
    if (!window.confirm(`${t("Remove saved config for")} “${editing.displayName}”?`)) return;
    setBusy(true);
    try {
      await client.deleteProvider(editing.id);
      const next = await reload();
      const first = next ? Object.keys(next.providers)[0] : undefined;
      setDraft(first ? { kind: "edit", id: first } : null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return { setDefault, remove };
}

function useModelsCopilot({ cp, open, core, editor }: { cp: Codepilot; open: boolean; core: ModelsCore; editor: ModelsEditor }) {
  const { client } = cp;
  const { draft, reload, setError, setBusy } = core;
  const { endpointId } = editor;
  /** GitHub device flow state for the Copilot row (polled while pending). */
  const [copilotAuth, setCopilotAuth] = useState<CopilotAuthSnapshot | null>(null);

  // The device flow runs inside the daemon; this just follows it. The token is
  // written to config server-side, so a reload is the only UI-side work.
  const copilotState = copilotAuth?.state;
  useEffect(() => {
    if (!open || copilotState !== "pending") return;
    let stopped = false;
    const timer = setInterval(() => {
      void client
        .copilotAuthStatus()
        .then((next) => {
          if (stopped) return;
          setCopilotAuth(next);
          if (next.state === "authorized") {
            cp.notify(t("GitHub account connected"));
            void reload();
          } else if (next.state === "error") {
            setError(next.error ?? t("GitHub authorization failed"));
          }
        })
        .catch((err: unknown) => setError(describeError(err)));
    }, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [open, copilotState, client, reload, cp, setError]);

  const beginCopilotAuth = async (): Promise<void> => {
    const id = (draft?.kind === "add" ? endpointId.trim() : draft?.id)?.trim();
    setBusy(true);
    setError(undefined);
    try {
      const next = await client.startCopilotAuth(id ? { providerId: id } : undefined);
      setCopilotAuth(next);
      if (next.state === "error") setError(next.error ?? t("GitHub authorization failed"));
      else if (next.verificationUri) {
        const u = safeExternalUrl(next.verificationUri);
        if (u) window.open(u, "_blank", "noopener");
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const stopCopilotAuth = async (): Promise<void> => {
    try {
      setCopilotAuth(await client.cancelCopilotAuth());
    } catch (err) {
      setError(describeError(err));
    }
  };

  return { copilotAuth, setCopilotAuth, beginCopilotAuth, stopCopilotAuth };
}

function useModelsEngineUpdate({ cp }: { cp: Codepilot }) {
  const { state, client } = cp;
  const [engineUpdate, setEngineUpdate] = useState<EngineUpdateRow | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<string | undefined>();

  const checkUpdates = useCallback(async (): Promise<void> => {
    if (state.connection !== "connected") return;
    setUpdateBusy(true);
    setUpdateMsg(undefined);
    try {
      const { engine } = await client.checkEngineUpdate();
      setEngineUpdate({
        current: engine.current,
        latest: engine.latest,
        available: engine.available,
        canAutoApply: engine.canAutoApply,
      });
      // Up-to-date is shown inline next to the button; clear prior messages.
      if (!engine.available) setUpdateMsg(undefined);
      else if (!engine.canAutoApply) {
        setUpdateMsg(t("Cannot auto-apply here (not a prefix install). Run: codepilot update"));
      }
    } catch (err) {
      setUpdateMsg(describeError(err));
    } finally {
      setUpdateBusy(false);
    }
  }, [client, state.connection]);

  const applyEngine = useCallback(async (): Promise<void> => {
    setUpdateBusy(true);
    setUpdateMsg(undefined);
    try {
      const r = await client.applyEngineUpdate();
      setUpdateMsg(r.message ?? (r.applied ? t("Restart CodePilot after updating the engine.") : undefined));
      if (r.applied) {
        setEngineUpdate((prev) =>
          prev
            ? {
                ...prev,
                current: r.version,
                available: false,
                latest: r.version,
              }
            : {
                current: r.version,
                latest: r.version,
                available: false,
                canAutoApply: true,
              },
        );
      }
    } catch (err) {
      setUpdateMsg(describeError(err));
    } finally {
      setUpdateBusy(false);
    }
  }, [client]);

  return {
    engineUpdate,
    setEngineUpdate,
    updateBusy,
    setUpdateBusy,
    updateMsg,
    setUpdateMsg,
    checkUpdates,
    applyEngine,
  };
}

export function useModelsSection(cp: Codepilot, open: boolean) {
  const core = useModelsCore(cp, open);
  const editor = useModelsEditor({ core });
  const actions = useModelsActions({ cp, core, editor });
  const lifecycle = useModelsProviderLifecycle({ cp, core });
  const copilot = useModelsCopilot({ cp, open, core, editor });
  const update = useModelsEngineUpdate({ cp });

  const catalogIds = (() => {
    const ids = new Set<string>();
    if (editor.remote) {
      for (const m of editor.remote) ids.add(m.id);
      return [...ids].sort((a, b) => a.localeCompare(b));
    }
    for (const m of editor.enabled) ids.add(m);
    return [...ids].sort((a, b) => a.localeCompare(b));
  })();
  const localEndpoint = isLocalBaseURL(editor.effectiveBaseURL());
  const canFetch = editor.protocol === "copilot" || localEndpoint || editor.apiKey.trim().length > 0 || !!core.editing?.saved.hasApiKey;

  // Copilot needs no baseURL either; its apiKey is a GitHub token, so it
  // belongs with the built-in vendors rather than under “Custom”.
  const vendorTemplates = (core.snap?.templates ?? []).filter((tmpl) => !tmpl.requiresBaseURL);
  const customTemplates = mergeCustomTemplates(core.snap?.templates ?? []);

  return {
    ...core,
    ...editor,
    ...actions,
    ...lifecycle,
    ...copilot,
    ...update,
    catalogIds,
    localEndpoint,
    canFetch,
    vendorTemplates,
    customTemplates,
    state: cp.state,
  };
}

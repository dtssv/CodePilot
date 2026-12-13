// Models settings section: endpoint list/chooser, per-endpoint editor
// (auth, headers, model catalog with capabilities), and the engine-update
// footer. Extracted from SettingsPanel as one concept — the shell keeps
// only tab navigation and delegates general/gateway/plugins to
// SettingsExtras. The hook owns all state; the component is a pure
// render of the hook object plus layout props, so the JSX moved
// verbatim and behavior is unchanged by construction.

import type {
  ConfigProviderPreset,
  ConfigSnapshot,
  CopilotAuthSnapshot,
  ModelCapabilities,
  ModelModality,
  ProviderTemplateInfo,
  RemoteModelInfo,
} from "../../protocol/client.js";
import { t } from "../../i18n.js";
import { PlusIcon, RefreshIcon } from "../Icons.js";
import { Field } from "./SettingsField.js";
import type {
  DraftMode,
  EngineUpdateRow,
  HeaderRow,
  SettingsNav,
  WireProtocol,
} from "./panelTypes.js";
import {
  ALL_MODALITIES,
  DEFAULT_MAX_OUTPUT,
  apiStyleFromWire,
  buildEndpointRows,
  clampContext,
  defaultCaps,
  formatContextTokens,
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

/** Provider + model settings drawer — endpoints are independent of vendor templates. */

import type { ModelsSectionApi } from "./useModelsSection.js";

export function ModelsSection({
  m,
  sheet,
  nav,
}: {
  m: ModelsSectionApi;
  sheet: boolean;
  nav: string;
}): React.ReactElement {
  const {
    snap,
    busy,
    draft,
    setDraft,
    chooserOpen,
    setChooserOpen,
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
    enabled,
    defaultModel,
    setDefaultModel,
    smallModel,
    setSmallModel,
    caps,
    expandedModels,
    fetching,
    copilotAuth,
    engineUpdate,
    updateBusy,
    updateMsg,
    protocol,
    rows,
    editing,
    checkUpdates,
    applyEngine,
    beginCopilotAuth,
    stopCopilotAuth,
    beginFromTemplate,
    effectiveBaseURL,
    fetchModels,
    ensureCaps,
    toggleModel,
    setModelContext,
    setModelMaxOutput,
    toggleModality,
    toggleExpanded,
    save,
    setDefault,
    remove,
    catalogIds,
    canFetch,
    vendorTemplates,
    customTemplates,
    state
  } = m;

  return (
    <>
    <div className={`flex min-h-0 flex-1 ${sheet ? "flex-col" : ""}`}>
      <div
        className={
          sheet
            ? "flex max-h-[38%] shrink-0 flex-col border-b border-[var(--color-edge-subtle)]"
            : "flex w-56 shrink-0 flex-col border-r border-[var(--color-edge-subtle)]"
        }
      >
        <div className="cp-eyebrow px-3 pt-3 pb-1">{t("Endpoints")}</div>
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
          {rows.length === 0 && (
            <div className="px-2 py-3 text-[11.5px] text-[var(--color-ink-faint)]">
              {t("No endpoints yet — add one below.")}
            </div>
          )}
          {rows.map((r) => {
            const active = draft?.kind === "edit" && r.id === draft.id;
            const n = r.saved.models?.length ?? 0;
            return (
              <button
                key={r.id}
                type="button"
                className={`mb-0.5 flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left transition-colors ${
                  active
                    ? "bg-[var(--color-accent-dim)] text-[var(--color-ink)]"
                    : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
                }`}
                onClick={() => setDraft({ kind: "edit", id: r.id })}
              >
                <span className="truncate text-[12.5px] font-medium">{r.displayName}</span>
                <span className="truncate text-[10.5px] text-[var(--color-ink-faint)]">
                  {r.provider}
                  {n ? ` · ${n} ${t("models")}` : ""}
                  {snap?.active.providerId === r.id ? ` · ${t("Default")}` : ""}
                </span>
              </button>
            );
          })}
        </div>
        <div className="relative border-t border-[var(--color-edge-subtle)] p-2">
          <button
            type="button"
            className={`flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] ${
              chooserOpen || draft?.kind === "add"
                ? "bg-[var(--color-accent-dim)] text-[var(--color-ink)]"
                : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
            }`}
            onClick={() => setChooserOpen((v) => !v)}
          >
            <PlusIcon className="h-3.5 w-3.5" />
            {t("Add endpoint")}
          </button>
          {chooserOpen && (
            <div
              className={
                sheet
                  ? "absolute left-2 right-2 top-full z-10 mt-1 max-h-56 overflow-auto rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface-raised)] py-1 shadow-lg"
                  : "absolute bottom-full left-2 right-2 z-10 mb-1 max-h-72 overflow-auto rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface-raised)] py-1 shadow-lg"
              }
            >
              <div className="cp-eyebrow px-3 pt-2 pb-1">{t("Built-in vendors")}</div>
              {vendorTemplates.map((tmpl) => (
                <button
                  key={tmpl.id}
                  type="button"
                  className="flex w-full flex-col px-3 py-1.5 text-left hover:bg-[var(--color-surface-hover)]"
                  onClick={() => beginFromTemplate(tmpl)}
                >
                  <span className="text-[12px] text-[var(--color-ink)]">
                    {templateLabel(tmpl)}
                  </span>
                </button>
              ))}
              <div className="cp-eyebrow px-3 pt-2 pb-1">{t("Custom")}</div>
              {customTemplates.map((tmpl) => (
                <button
                  key={tmpl.id}
                  type="button"
                  className="flex w-full px-3 py-1.5 text-left text-[12px] text-[var(--color-ink)] hover:bg-[var(--color-surface-hover)]"
                  onClick={() => beginFromTemplate(tmpl)}
                >
                  {templateLabel(tmpl)}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className={`min-w-0 flex-1 overflow-auto ${sheet ? "p-3" : "p-4"}`}>
        {!draft ? (
          <div className="text-[12.5px] text-[var(--color-ink-faint)]">
            {sheet
              ? t("Select an endpoint above, or add a new one.")
              : t("Select an endpoint on the left, or add a new one.")}
          </div>
        ) : (
          <div className="space-y-3">
            <div>
              <div className="text-[14px] font-semibold text-[var(--color-ink)]">
                {draft.kind === "add" ? t("New endpoint") : editing?.displayName}
              </div>
            </div>

            {draft.kind === "add" && (
              <Field
                label={t("Id")}
                value={endpointId}
                onChange={setEndpointId}
                placeholder="deepseek-work"
                mono
              />
            )}

            <Field
              label={t("Display name")}
              value={displayName}
              onChange={setDisplayName}
              placeholder={editing?.displayName}
            />

            {showBaseURL && (
              <label className="block">
                <span className="cp-eyebrow">{t("Protocol")}</span>
                <select
                  className="cp-input mt-0.5 w-full text-[12px]"
                  value={wire}
                  onChange={(e) => setWire(e.target.value as WireProtocol)}
                >
                  <option value="openai-chat">{t("OpenAI Chat Completions")}</option>
                  <option value="openai-responses">{t("OpenAI Responses")}</option>
                  <option value="anthropic">{t("Anthropic Messages")}</option>
                  <option value="gemini">{t("Google Gemini")}</option>
                  <option value="copilot">{t("GitHub Copilot")}</option>
                  <option value="azure">{t("Azure OpenAI")}</option>
                </select>
              </label>
            )}

            {showBaseURL ? (
              <Field
                label={t("baseURL")}
                value={baseURL}
                onChange={setBaseURL}
                placeholder={
                  wire === "anthropic"
                    ? "https://host/inference/anthropic"
                    : wire === "gemini"
                      ? "https://host/inference/google/v1beta"
                      : wire === "openai-responses" || wire === "openai-chat"
                        ? "https://host/inference/openai/v1"
                        : "https://api.example.com/v1"
                }
                mono
              />
            ) : (
              <div className="rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-bg)] px-3 py-2 text-[11.5px] text-[var(--color-ink-faint)]">
                {t("Endpoint is built-in — no baseURL needed.")}
                {effectiveBaseURL() && (
                  <div className="mt-0.5 font-mono text-[10.5px] opacity-80">
                    {effectiveBaseURL()}
                  </div>
                )}
              </div>
            )}

            {protocol === "copilot" ? (
              <div className="rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-bg)] px-3 py-2.5">
                <div className="cp-eyebrow">{t("GitHub account")}</div>
                {copilotAuth?.state === "pending" ? (
                  <>
                    <p className="mt-1 text-[11.5px] text-[var(--color-ink-dim)]">
                      {t("Enter this code on GitHub to authorize:")}
                    </p>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <span className="rounded bg-[var(--color-surface)] px-2 py-0.5 font-mono text-[15px] tracking-[0.18em] text-[var(--color-ink)]">
                        {copilotAuth.userCode ?? "····"}
                      </span>
                      <a
                        className="text-[11.5px] text-[var(--color-accent)] underline"
                        href={copilotAuth.verificationUri ?? "https://github.com/login/device"}
                        target="_blank"
                        rel="noreferrer noopener"
                      >
                        {copilotAuth.verificationUri ?? "github.com/login/device"}
                      </a>
                    </div>
                    <p className="mt-1 text-[11px] text-[var(--color-ink-faint)]">
                      {t("Waiting for approval…")}
                    </p>
                    <button
                      type="button"
                      className="cp-btn mt-2 text-[11px]"
                      onClick={() => void stopCopilotAuth()}
                    >
                      {t("Cancel")}
                    </button>
                  </>
                ) : (
                  <>
                    <p className="mt-1 text-[11.5px] text-[var(--color-ink-faint)]">
                      {editing?.saved.hasApiKey
                        ? `${t("Connected")} ····${editing.saved.apiKeyHint ?? ""}`
                        : t("Not connected — sign in with your GitHub account.")}
                    </p>
                    <button
                      type="button"
                      className="cp-btn mt-2 text-[11px]"
                      disabled={busy}
                      onClick={() => void beginCopilotAuth()}
                    >
                      {editing?.saved.hasApiKey
                        ? t("Re-authorize GitHub")
                        : t("Authorize with GitHub")}
                    </button>
                  </>
                )}
                <p className="mt-1.5 text-[10.5px] text-[var(--color-ink-faint)]">
                  {t("Or paste a token manually below.")}
                </p>
                <input
                  type="password"
                  className="cp-input mt-1 w-full font-mono text-[12px]"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={
                    editing?.saved.hasApiKey
                      ? `····${editing.saved.apiKeyHint} (${t("leave blank to keep")})`
                      : t("ghp_… or a fine-grained token with Copilot access")
                  }
                />
              </div>
            ) : (
              <Field
                label={t("apiKey")}
                value={apiKey}
                onChange={setApiKey}
                type="password"
                mono
                placeholder={
                  editing?.saved.hasApiKey
                    ? `····${editing.saved.apiKeyHint} (${t("leave blank to keep")})`
                    : t("Paste API key")
                }
              />
            )}

            {showBaseURL && (
              <div>
                <div className="cp-eyebrow mb-1">{t("Request headers")}</div>
                <div className="space-y-1.5">
                  {headerRows.map((row, i) => (
                    <div key={i} className="flex gap-1.5">
                      <input
                        className="cp-input min-w-0 flex-1 font-mono text-[11px]"
                        value={row.key}
                        placeholder="Header-Name"
                        onChange={(e) => {
                          const next = [...headerRows];
                          next[i] = { ...row, key: e.target.value };
                          setHeaderRows(next);
                        }}
                      />
                      <input
                        className="cp-input min-w-0 flex-[1.4] font-mono text-[11px]"
                        value={row.value}
                        placeholder="value"
                        onChange={(e) => {
                          const next = [...headerRows];
                          next[i] = { ...row, value: e.target.value };
                          setHeaderRows(next);
                        }}
                      />
                      <button
                        type="button"
                        className="cp-btn shrink-0 px-2"
                        onClick={() =>
                          setHeaderRows(headerRows.filter((_, j) => j !== i))
                        }
                        title={t("Remove")}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="cp-btn text-[11px]"
                    onClick={() =>
                      setHeaderRows([...headerRows, { key: "", value: "" }])
                    }
                  >
                    {t("Add header")}
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="cp-btn"
                disabled={fetching || busy || !canFetch}
                onClick={() => void fetchModels()}
                title={!canFetch ? t("Enter an API key before fetching models") : undefined}
              >
                {fetching ? t("Fetching…") : t("Fetch models")}
              </button>
            </div>

            <div>
              <div className="cp-eyebrow mb-1.5">{t("Models")}</div>
              <div className="max-h-72 overflow-auto rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-bg)] p-2">
                {catalogIds.length === 0 ? (
                  <div className="px-2 py-3 text-[11.5px] text-[var(--color-ink-faint)]">
                    {!canFetch
                      ? t("Enter an API key, then fetch the real model list.")
                      : t("No models yet — click Fetch models, then tick what you want.")}
                  </div>
                ) : (
                  catalogIds.map((m) => {
                    const on = enabled.includes(m);
                    const expanded = expandedModels.has(m);
                    const c = on ? (caps[m] ?? ensureCaps(m)) : undefined;
                    return (
                      <div
                        key={m}
                        className="rounded-md px-2 py-1 hover:bg-[var(--color-surface-hover)]"
                      >
                        <div className="flex items-center gap-1.5">
                          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              checked={on}
                              onChange={() => toggleModel(m)}
                              className="accent-[var(--color-accent)]"
                            />
                            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--color-ink)]">
                              {m}
                            </span>
                          </label>
                          {on && (
                            <button
                              type="button"
                              className="shrink-0 rounded p-0.5 text-[var(--color-ink-faint)] hover:bg-[var(--color-surface)] hover:text-[var(--color-ink)]"
                              aria-expanded={expanded}
                              title={expanded ? t("Collapse") : t("Expand")}
                              onClick={() => toggleExpanded(m)}
                            >
                              <svg
                                className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-180" : ""}`}
                                viewBox="0 0 16 16"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.75"
                                aria-hidden
                              >
                                <path d="M4 6l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
                              </svg>
                            </button>
                          )}
                        </div>
                        {on && expanded && c && (
                          <div className="ml-6 mt-1 mb-1 space-y-1.5 border-l border-[var(--color-edge-subtle)] pl-2.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[10.5px] text-[var(--color-ink-faint)]">
                                {t("Context window")}
                              </span>
                              <input
                                type="number"
                                className="cp-input w-28 font-mono text-[11px]"
                                min={1}
                                max={c.contextWindowMax}
                                value={c.contextWindow}
                                onChange={(e) =>
                                  setModelContext(m, Number(e.target.value))
                                }
                              />
                              {c.contextWindowMax !== undefined && (
                                <span className="text-[10.5px] text-[var(--color-ink-faint)]">
                                  / {formatContextTokens(c.contextWindowMax)}{" "}
                                  {t("max (provider)")}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[10.5px] text-[var(--color-ink-faint)]">
                                {t("Max output tokens")}
                              </span>
                              <input
                                type="number"
                                className="cp-input w-28 font-mono text-[11px]"
                                min={1}
                                value={c.maxOutputTokens ?? DEFAULT_MAX_OUTPUT}
                                onChange={(e) =>
                                  setModelMaxOutput(m, Number(e.target.value))
                                }
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[10.5px] text-[var(--color-ink-faint)]">
                                {t("Modalities")}
                              </span>
                              {ALL_MODALITIES.map((mod) => (
                                <label
                                  key={mod}
                                  className="flex items-center gap-1 text-[11px] text-[var(--color-ink-dim)]"
                                >
                                  <input
                                    type="checkbox"
                                    checked={c.modalities.includes(mod)}
                                    disabled={mod === "text"}
                                    onChange={() => toggleModality(m, mod)}
                                    className="accent-[var(--color-accent)]"
                                  />
                                  {t(mod)}
                                </label>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              {enabled.length > 0 && (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <label className="block">
                    <span className="cp-eyebrow">{t("Default model")}</span>
                    <select
                      className="cp-input mt-0.5 w-full font-mono text-[12px]"
                      value={defaultModel}
                      onChange={(e) => setDefaultModel(e.target.value)}
                    >
                      {enabled.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="cp-eyebrow">smallModel</span>
                    <select
                      className="cp-input mt-0.5 w-full font-mono text-[12px]"
                      value={smallModel}
                      onChange={(e) => setSmallModel(e.target.value)}
                    >
                      <option value="">—</option>
                      {enabled.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>

            <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--color-edge-subtle)] pt-3">
              {draft.kind === "edit" && editing && (
                <>
                  <button
                    type="button"
                    className="cp-btn-ghost text-[var(--color-remove)]"
                    disabled={busy}
                    onClick={() => void remove()}
                  >
                    {t("Clear saved")}
                  </button>
                  {snap?.active.providerId !== editing.id && (
                    <button
                      type="button"
                      className="cp-btn-ghost"
                      disabled={busy}
                      onClick={() => void setDefault()}
                    >
                      {t("Set as default")}
                    </button>
                  )}
                </>
              )}
              <button type="button" className="cp-btn" disabled={busy} onClick={() => void save()}>
                {t("Save")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>

    {nav === "models" && (
    <div className="shrink-0 border-t border-[var(--color-edge-subtle)] px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="cp-btn-ghost py-0.5 text-[11.5px]"
          disabled={updateBusy || state.connection !== "connected"}
          onClick={() => void checkUpdates()}
        >
          <RefreshIcon className="h-3 w-3" />
          {updateBusy ? t("Checking…") : t("Check for updates")}
        </button>
        {engineUpdate && !engineUpdate.available && (
          <span className="text-[11.5px] text-[var(--color-add)]">{t("Up to date")}</span>
        )}
        {engineUpdate?.available && engineUpdate.latest && (
          <>
            <span className="font-mono text-[11.5px] text-[var(--color-ink-dim)]">
              {engineUpdate.current} → {engineUpdate.latest}
            </span>
            <button
              type="button"
              className="cp-btn py-0.5 text-[11.5px]"
              disabled={updateBusy || !engineUpdate.canAutoApply}
              onClick={() => void applyEngine()}
              title={
                engineUpdate.canAutoApply
                  ? undefined
                  : t("Cannot auto-apply here (not a prefix install). Run: codepilot update")
              }
            >
              {t("Confirm update")}
            </button>
          </>
        )}
      </div>
      {updateMsg && (
        <div className="mt-1.5 text-[11.5px] text-[var(--color-ink-dim)]">{updateMsg}</div>
      )}
    </div>
    )}
    </>
  );
}

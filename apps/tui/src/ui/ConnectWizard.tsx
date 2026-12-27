/**
 * Interactive `/connect` flow: pick a vendor template,
 * enter key (+ baseURL for custom), optionally fetch models, save preset.
 */

import type { ProviderPreset, ProviderTemplate, RemoteModelInfo } from "@codepilot/core";
import { nextProviderId, PROVIDER_TEMPLATES, resolveModelCapabilities } from "@codepilot/providers/providerCatalog.js";
import { Box, useInput, useStdout } from "ink";
import React from "react";
import { tuiConfigRpc } from "../configRpc.js";
import { t } from "../i18n.js";
import { copyToClipboard } from "./clipboard.js";
import { type ConfiguredEndpoint, firstStepFor, hasStoredKey, matchConfiguredEndpoint } from "./connectStep.js";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import { truncateToWidth } from "./textWidth.js";
import { color as palette } from "./theme.js";

export interface ConnectWizardProps {
  /** Existing providers-map ids (for unique id allocation). */
  existingIds: string[];
  /** Provider presets. A vendor that already has an endpoint is marked in the
   * list and edited in place instead of being added a second time. */
  providers?: Record<string, unknown>;
  onDone: (result: { id: string; model: string; cancelled?: boolean }) => void;
}

type Step =
  | { kind: "pick-vendor" }
  | {
      kind: "base-url";
      template: ProviderTemplate;
      id: string;
      existing?: ConfiguredEndpoint;
    }
  | {
      kind: "copilot-auth";
      template: ProviderTemplate;
      id: string;
      existing?: ConfiguredEndpoint;
    }
  | {
      kind: "api-key";
      template: ProviderTemplate;
      id: string;
      baseURL?: string;
      existing?: ConfiguredEndpoint;
    }
  | {
      kind: "probe";
      template: ProviderTemplate;
      id: string;
      baseURL?: string;
      apiKey: string;
      existing?: ConfiguredEndpoint;
    }
  | {
      kind: "models";
      template: ProviderTemplate;
      id: string;
      baseURL?: string;
      apiKey: string;
      remote: RemoteModelInfo[];
      existing?: ConfiguredEndpoint;
    }
  | {
      kind: "model-input";
      template: ProviderTemplate;
      id: string;
      baseURL?: string;
      apiKey: string;
      existing?: ConfiguredEndpoint;
      error?: string;
    }
  | { kind: "saving" };

/** Live state of the GitHub device grant shown while we wait for approval. */
type CopilotAuthState = { status: "starting" } | { status: "pending"; userCode: string; verificationUri: string } | { status: "error"; error: string };

async function awaitCopilotAuth(
  providerId: string,
  opts: {
    onPending: (userCode: string, verificationUri: string) => void;
    stopped: () => boolean;
  },
): Promise<{ state: string; error?: string | undefined }> {
  const rpc = tuiConfigRpc();
  let snap = await rpc.copilotAuthStart(providerId);
  if (snap.userCode && snap.verificationUri) opts.onPending(snap.userCode, snap.verificationUri);
  for (;;) {
    if (opts.stopped()) return { state: "idle" };
    if (snap.state === "authorized") return { state: "authorized" };
    if (snap.state === "error") return { state: "error", error: snap.error ?? t("Sign-in failed") };
    if (snap.state === "idle") return { state: "idle" };
    await new Promise((r) => setTimeout(r, 500));
    if (opts.stopped()) return { state: "idle" };
    snap = await rpc.copilotAuthStatus();
    if (snap.userCode && snap.verificationUri) opts.onPending(snap.userCode, snap.verificationUri);
  }
}

export function ConnectWizard(props: ConnectWizardProps): React.ReactElement {
  const { existingIds, providers, onDone } = props;
  const [step, setStep] = React.useState<Step>({ kind: "pick-vendor" });
  const [error, setError] = React.useState<string | undefined>();
  const [copilot, setCopilot] = React.useState<CopilotAuthState>({
    status: "starting",
  });
  /** Bumped by Enter on an error so the device grant can be retried. */
  const [, setRetry] = React.useState(0);
  /** Feedback for the `c` (copy code) key on the pending screen. */
  const [copyState, setCopyState] = React.useState<"idle" | "ok" | "manual">("idle");
  // `onDone` is rebuilt by the caller on every render; reading it through a ref
  // keeps the device-flow effect from restarting on each parent re-render.
  const onDoneRef = React.useRef(onDone);
  onDoneRef.current = onDone;

  useInput((input, key) => {
    if (isEscape(input, key)) {
      onDone({ id: "", model: "", cancelled: true });
      return;
    }
    if (step.kind === "copilot-auth" && copilot.status === "pending" && input === "c") {
      const how = copyToClipboard(copilot.userCode);
      setCopyState(how === "failed" ? "manual" : "ok");
      return;
    }
    if (step.kind === "copilot-auth" && copilot.status === "error" && key.return) {
      setRetry((n) => n + 1);
    }
  });

  const vendors = [...PROVIDER_TEMPLATES];
  const copilotStep = step.kind === "copilot-auth" ? step : null;
  const probeStep = step.kind === "probe" ? step : null;

  // Copilot has no API key: mint a GitHub token with the device grant, then
  // hand the token to the same probe → model-picker path as the other vendors.
  React.useEffect(() => {
    if (!copilotStep) return;
    let stale = false;
    setCopilot({ status: "starting" });
    setCopyState("idle");
    void (async () => {
      try {
        // The server hosts the device flow and persists the token into this
        // provider preset; the client only drives the poll and model probe.
        const result = await awaitCopilotAuth(copilotStep.id, {
          onPending: (userCode, verificationUri) => {
            if (!stale) setCopilot({ status: "pending", userCode, verificationUri });
          },
          stopped: () => stale,
        });
        if (stale || result.state === "idle") return;
        if (result.state === "error") {
          setCopilot({ status: "error", error: result.error ?? t("Sign-in failed") });
          return;
        }
        setStep({
          kind: "probe",
          template: copilotStep.template,
          id: copilotStep.id,
          baseURL: copilotStep.template.baseURL,
          apiKey: "",
          existing: copilotStep.existing,
        });
      } catch (err) {
        if (stale) return;
        setCopilot({
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return () => {
      stale = true;
      void tuiConfigRpc()
        .copilotAuthCancel()
        .catch(() => undefined);
    };
  }, [copilotStep]);

  // One probe decides the next screen: a provider that answers with a model
  // list gets the picker, one that cannot be listed is saved as configured.
  React.useEffect(() => {
    if (!probeStep) return;
    let stale = false;
    const { template, id, baseURL, apiKey, existing } = probeStep;
    void (async () => {
      let remote: RemoteModelInfo[] = [];
      try {
        remote = await tuiConfigRpc().listRemoteModels({
          providerId: id,
          provider: template.provider,
          baseURL,
          ...(apiKey ? { apiKey } : {}),
        });
      } catch (err) {
        if (stale) return;
        // A stored Copilot token can expire — authorize again, same endpoint.
        if (template.provider === "copilot") {
          setStep({ kind: "copilot-auth", template, id, existing });
          return;
        }
        setError(err instanceof Error ? err.message : String(err));
        setStep({ kind: "api-key", template, id, baseURL, existing });
        return;
      }
      if (stale) return;
      if (remote.length === 0) {
        const models = existing?.models?.length ? existing.models : template.models?.length ? [...template.models] : [];
        if (models.length === 0) {
          setStep({
            kind: "model-input",
            template,
            id,
            baseURL,
            apiKey,
            existing,
            error: t("The endpoint returned no model list; enter a model id."),
          });
          return;
        }
        try {
          await savePreset(id, template, baseURL, apiKey, models);
        } catch (err) {
          if (stale) return;
          setError(err instanceof Error ? err.message : String(err));
          setStep({ kind: "api-key", template, id, baseURL, existing });
          return;
        }
        if (stale) return;
        onDoneRef.current({ id, model: models[0]! });
        return;
      }
      setStep({
        kind: "models",
        template,
        id,
        baseURL,
        apiKey,
        remote,
        existing,
      });
    })();
    return () => {
      stale = true;
    };
  }, [probeStep]);

  if (step.kind === "pick-vendor") {
    return <PickVendorStep vendors={vendors} providers={providers} existingIds={existingIds} setError={setError} setStep={setStep} />;
  }

  if (step.kind === "base-url") {
    return <BaseUrlStep step={step} setStep={setStep} />;
  }

  if (step.kind === "copilot-auth") {
    return <CopilotAuthStep step={step} copilot={copilot} copyState={copyState} />;
  }

  if (step.kind === "probe") {
    return <ProbeStep step={step} />;
  }

  if (step.kind === "api-key") {
    return <ApiKeyStep step={step} error={error} setError={setError} setStep={setStep} />;
  }

  if (step.kind === "model-input") {
    return <ModelInputStep step={step} error={error} setError={setError} setStep={setStep} onDone={onDone} />;
  }

  if (step.kind === "models") {
    return <ModelsStep step={step} error={error} setError={setError} setStep={setStep} onDone={onDone} />;
  }

  return (
    <WizardFrame title={t("Connect provider")}>
      <Text dimColor>{t("Saving…")}</Text>
    </WizardFrame>
  );
}

type SetStep = React.Dispatch<React.SetStateAction<Step>>;
type SetError = React.Dispatch<React.SetStateAction<string | undefined>>;

function PickVendorStep({
  vendors,
  providers,
  existingIds,
  setError,
  setStep,
}: {
  vendors: ProviderTemplate[];
  providers: ConnectWizardProps["providers"];
  existingIds: string[];
  setError: SetError;
  setStep: SetStep;
}): React.ReactElement {
  return (
    <WizardFrame title={t("Connect provider")} hint={t("Esc cancel")}>
      <Text dimColor>{t("Select a vendor (or custom OpenAI / Claude protocol):")}</Text>
      <OptionList
        options={vendors.map((tpl) => {
          // Custom gateways are never matched: each pick creates a new one.
          const configured = matchConfiguredEndpoint(tpl, providers);
          const detail = tpl.requiresBaseURL ? t("needs baseURL") : (tpl.description ?? tpl.provider);
          return {
            label: tpl.displayName,
            description: configured ? `✓ ${t("configured")} · ${detail}` : detail,
            value: tpl.id,
          };
        })}
        onPick={(id) => {
          const template = vendors.find((tpl) => tpl.id === id)!;
          const existing = matchConfiguredEndpoint(template, providers);
          const endpointId = existing?.id ?? nextProviderId(template.id, existingIds);
          const next = firstStepFor(template);
          setError(undefined);
          if (next.kind === "copilot-auth") {
            // A readable token on the stored endpoint is reused; the model
            // picker below still allows changing models or re-authorizing.
            if (existing && hasStoredKey(existing)) {
              setStep({
                kind: "probe",
                template,
                id: endpointId,
                baseURL: existing.baseURL ?? template.baseURL,
                apiKey: existing.apiKey!,
                existing,
              });
            } else {
              setStep({
                kind: "copilot-auth",
                template,
                id: endpointId,
                existing,
              });
            }
          } else if (next.kind === "base-url") {
            setStep({ kind: "base-url", template, id: endpointId, existing });
          } else {
            setStep({
              kind: "api-key",
              template,
              id: endpointId,
              baseURL: template.baseURL,
              existing,
            });
          }
        }}
      />
    </WizardFrame>
  );
}

function BaseUrlStep({ step, setStep }: { step: Extract<Step, { kind: "base-url" }>; setStep: SetStep }): React.ReactElement {
  return (
    <WizardFrame title={`${t("Connect ·")} ${step.template.displayName}`} hint={t("Esc cancel")}>
      <Text>{t("baseURL (required for custom gateways):")}</Text>
      <FreeText
        placeholder="https://api.example.com/v1"
        onSubmit={(baseURL) => {
          setStep({
            kind: "api-key",
            template: step.template,
            id: step.id,
            baseURL,
            existing: step.existing,
          });
        }}
      />
    </WizardFrame>
  );
}

function CopilotAuthStep({
  step,
  copilot,
  copyState,
}: {
  step: Extract<Step, { kind: "copilot-auth" }>;
  copilot: CopilotAuthState;
  copyState: "idle" | "ok" | "manual";
}): React.ReactElement {
  return (
    <WizardFrame title={`${t("Connect ·")} ${step.template.displayName}`} hint={t("Esc cancel")}>
      {step.existing && (
        <Text dimColor>
          {t("Re-authorizing replaces the GitHub token of")} {step.existing.id}.
        </Text>
      )}
      {copilot.status === "starting" && <Text dimColor>{t("Requesting a GitHub code…")}</Text>}
      {copilot.status === "error" && (
        <>
          <Text color={palette.remove}>{copilot.error}</Text>
          <Text dimColor>{t("Enter to retry · Esc cancel")}</Text>
        </>
      )}
      {copilot.status === "pending" && (
        <>
          <Text>{t("Open this page and enter the code:")}</Text>
          <Text color={palette.accent}>{copilot.verificationUri}</Text>
          <Box marginY={1}>
            <Text bold>{copilot.userCode}</Text>
          </Box>
          {copyState === "ok" ? (
            <Text dimColor>{t("Code copied to the clipboard.")}</Text>
          ) : copyState === "manual" ? (
            <Text dimColor>{t("Copy it by hand — no clipboard helper found.")}</Text>
          ) : (
            <Text dimColor>{t("Press c to copy the code")}</Text>
          )}
          <Text dimColor>{t("Waiting for approval… · Esc cancel")}</Text>
        </>
      )}
    </WizardFrame>
  );
}

function ProbeStep({ step }: { step: Extract<Step, { kind: "probe" }> }): React.ReactElement {
  return (
    <WizardFrame title={`${t("Connect ·")} ${step.template.displayName}`}>
      <Text dimColor>{step.existing ? t("Updating {id}…", { id: step.existing.id }) : t("Checking credentials…")}</Text>
    </WizardFrame>
  );
}

function ApiKeyStep({
  step,
  error,
  setError,
  setStep,
}: {
  step: Extract<Step, { kind: "api-key" }>;
  error: string | undefined;
  setError: SetError;
  setStep: SetStep;
}): React.ReactElement {
  const keepsCurrent = hasStoredKey(step.existing);
  return (
    <WizardFrame title={`${t("Connect ·")} ${step.template.displayName}`} hint={t("Esc cancel")}>
      {error && <Text color={palette.remove}>{error}</Text>}
      {step.existing && (
        <Text dimColor>
          {t("Editing {id}", { id: step.existing.id })}
          {keepsCurrent ? t(" · the stored key is kept") : ""}
        </Text>
      )}
      <Text>
        {t("API key")}
        {keepsCurrent ? t(" (Enter keeps the current one)") : ""}:
      </Text>
      <FreeText
        mask
        allowEmpty={keepsCurrent}
        placeholder={keepsCurrent ? t("current key kept") : t("sk-…")}
        onSubmit={(input) => {
          const apiKey = input.trim() !== "" ? input : (step.existing?.apiKey ?? "");
          if (!apiKey) return;
          setError(undefined);
          setStep({
            kind: "probe",
            template: step.template,
            id: step.id,
            baseURL: step.baseURL,
            apiKey,
            existing: step.existing,
          });
        }}
      />
      <Text dimColor>{t("Enter to fetch models · Esc cancel")}</Text>
    </WizardFrame>
  );
}

function ModelInputStep({
  step,
  setError,
  setStep,
  onDone,
}: {
  step: Extract<Step, { kind: "model-input" }>;
  error: string | undefined;
  setError: SetError;
  setStep: SetStep;
  onDone: ConnectWizardProps["onDone"];
}): React.ReactElement {
  return (
    <WizardFrame title={`${t("Connect ·")} ${step.template.displayName}`} hint={t("Esc cancel")}>
      {step.error && <Text color={palette.remove}>{step.error}</Text>}
      <Text>{t("Model id(s), comma-separated:")}</Text>
      <FreeText
        placeholder={t("model id")}
        onSubmit={(input) => {
          const models = input.split(/[,\s]+/).filter(Boolean);
          if (models.length === 0) return;
          setError(undefined);
          setStep({ kind: "saving" });
          void (async () => {
            try {
              await savePreset(step.id, step.template, step.baseURL, step.apiKey, models);
              onDone({ id: step.id, model: models[0]! });
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
              setStep({ ...step, error: t("Could not save the provider.") });
            }
          })();
        }}
      />
      <Text dimColor>{t("Enter to save · Esc cancel")}</Text>
    </WizardFrame>
  );
}

function ModelsStep({
  step,
  error,
  setError,
  setStep,
  onDone,
}: {
  step: Extract<Step, { kind: "models" }>;
  error: string | undefined;
  setError: SetError;
  setStep: SetStep;
  onDone: ConnectWizardProps["onDone"];
}): React.ReactElement {
  const options = step.remote.slice(0, 40).map((m) => {
    const bits = [
      m.contextWindowMax ? (m.contextWindowMax >= 1000 ? `${Math.round(m.contextWindowMax / 1000)}k` : String(m.contextWindowMax)) : undefined,
      m.modalities?.join("+"),
    ].filter(Boolean);
    return {
      label: bits.length ? `${m.id} (${bits.join(", ")})` : m.id,
      value: m.id,
    };
  });
  const configured = step.existing?.models ?? (step.existing?.model ? [step.existing.model] : []);
  const canReauthorize = step.template.provider === "copilot";
  return (
    <WizardFrame
      title={`${t("Connect ·")} ${step.template.displayName}`}
      hint={canReauthorize ? t("Space toggle · r re-authorize · Enter save") : t("Space toggle · Enter save")}
    >
      {error && <Text color={palette.remove}>{error}</Text>}
      {step.existing && <Text dimColor>{t("Editing {id}", { id: step.existing.id })}</Text>}
      <Text>{t("Enable models (at least one):")}</Text>
      <MultiPick
        options={options}
        initial={configured}
        onKey={(input) => {
          if (input !== "r" || !canReauthorize) return false;
          setStep({
            kind: "copilot-auth",
            template: step.template,
            id: step.id,
            existing: step.existing,
          });
          return true;
        }}
        onPick={async (picked) => {
          if (picked.length === 0) {
            setError(t("Select at least one model"));
            return;
          }
          setStep({ kind: "saving" });
          try {
            await savePreset(step.id, step.template, step.baseURL, step.apiKey, picked, step.remote);
            onDone({ id: step.id, model: picked[0]! });
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
            setStep(step);
          }
        }}
      />
    </WizardFrame>
  );
}

async function savePreset(
  id: string,
  template: ProviderTemplate,
  baseURL: string | undefined,
  apiKey: string,
  models: string[],
  remote: RemoteModelInfo[] = [],
): Promise<void> {
  const modelCapabilities: NonNullable<ProviderPreset["modelCapabilities"]> = {};
  for (const modelId of models) {
    const info = remote.find((r) => r.id === modelId);
    modelCapabilities[modelId] = resolveModelCapabilities(modelId, info);
  }
  const preset: ProviderPreset = {
    provider: template.provider,
    displayName: template.displayName,
    baseURL: baseURL ?? template.baseURL,
    apiKey,
    model: models[0],
    smallModel: template.smallModel,
    models,
    modelCapabilities,
    apiStyle: template.apiStyle,
    bedrockApi: template.bedrockApi,
  };
  await tuiConfigRpc().upsertProvider(id, preset, { setActive: true });
}

function WizardFrame({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }): React.ReactElement {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={palette.accent} paddingX={1}>
      <Box>
        <Text bold color={palette.accent}>
          /connect{" "}
        </Text>
        <Text bold>{title}</Text>
        {hint ? (
          <>
            <Box flexGrow={1} />
            <Text dimColor>{hint}</Text>
          </>
        ) : null}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {children}
      </Box>
    </Box>
  );
}

function OptionList({
  options,
  onPick,
}: {
  options: Array<{ label: string; description?: string; value: string }>;
  onPick(value: string): void;
}): React.ReactElement {
  const [cursor, setCursor] = React.useState(0);
  useInput((input, key) => {
    if (options.length === 0) return;
    if (key.upArrow) setCursor((i) => (i - 1 + options.length) % options.length);
    else if (key.downArrow) setCursor((i) => (i + 1) % options.length);
    else if (key.return) {
      const opt = options[Math.min(cursor, options.length - 1)];
      if (opt) onPick(opt.value);
    } else {
      const n = Number.parseInt(input, 10);
      if (!Number.isNaN(n) && n >= 1 && n <= options.length && String(n) === input) {
        onPick(options[n - 1]!.value);
      }
    }
  });
  // Rows must be exactly one terminal line each and the list height stable
  // between renders: a wrapped row makes Ink erase the wrong line count on the
  // next repaint, which is what interleaved two frames into overlapping text.
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 8);
  const WINDOW = 12;
  const start = Math.max(0, Math.min(cursor - Math.floor(WINDOW / 2), options.length - WINDOW));
  const visible = options.slice(start, start + WINDOW);
  return (
    <Box flexDirection="column">
      {start > 0 ? <Text dimColor> ↑ {start} more</Text> : null}
      {visible.map((opt, vi) => {
        const i = start + vi;
        const head = `${i === cursor ? "▶" : " "} ${i + 1}. ${opt.label}`;
        const line = opt.description ? `${head} — ${opt.description}` : head;
        return (
          <Text key={opt.value} inverse={i === cursor} wrap="truncate-end">
            {truncateToWidth(line, width)}
          </Text>
        );
      })}
      {start + WINDOW < options.length ? <Text dimColor> ↓ {options.length - start - WINDOW} more</Text> : null}
    </Box>
  );
}

function MultiPick({
  options,
  initial,
  onPick,
  onKey,
}: {
  options: Array<{ label: string; value: string }>;
  initial?: string[];
  onPick(values: string[]): void | Promise<void>;
  onKey?(input: string): boolean;
}): React.ReactElement {
  const [cursor, setCursor] = React.useState(0);
  const [checked, setChecked] = React.useState<Set<number>>(() => {
    const preset = new Set(options.map((o, i) => (initial?.includes(o.value) ? i : -1)).filter((i) => i >= 0));
    return preset.size > 0 ? preset : new Set([0]);
  });
  useInput((input, key) => {
    if (key.upArrow) setCursor((i) => (i - 1 + options.length) % options.length);
    else if (key.downArrow) setCursor((i) => (i + 1) % options.length);
    else if (input === " ") {
      setChecked((prev) => {
        const next = new Set(prev);
        if (next.has(cursor)) next.delete(cursor);
        else next.add(cursor);
        return next;
      });
    } else if (key.return) {
      void onPick(options.filter((_, i) => checked.has(i)).map((o) => o.value));
    } else if (input.length > 0 && onKey?.(input)) {
      return;
    }
  });
  // Same invariant as OptionList: one terminal row per entry, bounded height.
  const { stdout } = useStdout();
  const width = Math.max(20, (stdout.columns || 80) - 8);
  const WINDOW = 12;
  const start = Math.max(0, Math.min(cursor - Math.floor(WINDOW / 2), options.length - WINDOW));
  const visible = options.slice(start, start + WINDOW);
  return (
    <Box flexDirection="column">
      {start > 0 ? <Text dimColor> ↑ {start} more</Text> : null}
      {visible.map((opt, vi) => {
        const i = start + vi;
        return (
          <Text key={opt.value} inverse={i === cursor} wrap="truncate-end">
            {truncateToWidth(`${i === cursor ? "▶" : " "} ${checked.has(i) ? "[x]" : "[ ]"} ${opt.label}`, width)}
          </Text>
        );
      })}
      {start + WINDOW < options.length ? <Text dimColor> ↓ {options.length - start - WINDOW} more</Text> : null}
    </Box>
  );
}

function FreeText({
  onSubmit,
  placeholder,
  mask,
  allowEmpty,
}: {
  onSubmit(text: string): void;
  placeholder?: string;
  mask?: boolean;
  /** Let Enter submit an empty value (an existing secret is being kept). */
  allowEmpty?: boolean;
}): React.ReactElement {
  const [value, setValue] = React.useState("");
  useInput((input, key) => {
    if (key.return) {
      const text = value.trim();
      if (!text && !allowEmpty) return;
      onSubmit(text);
      return;
    }
    if (key.backspace || key.delete) {
      if (value.length > 0) setValue(value.slice(0, -1));
      return;
    }
    if (input.length > 0 && !key.ctrl && !key.meta) setValue(value + input);
  });
  const shown = mask ? "•".repeat(value.length) : value;
  return <Text>› {shown.length === 0 ? <Text dimColor>{placeholder ?? ""}</Text> : shown}</Text>;
}

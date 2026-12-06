/**
 * Interactive `/connect` flow: pick a vendor template,
 * enter key (+ baseURL for custom), optionally fetch models, save preset.
 */

import {
  CopilotAuthError,
  listRemoteModels,
  nextProviderId,
  PROVIDER_TEMPLATES,
  type ProviderPreset,
  type ProviderTemplate,
  pollCopilotDeviceFlow,
  type RemoteModelInfo,
  resolveModelCapabilities,
  setUserActiveEndpoint,
  startCopilotDeviceFlow,
  upsertUserProvider,
} from "@codepilot/core";
import { Box, useInput, useStdout } from "ink";
import { Text } from "./safeText.js";
import React from "react";
import { copyToClipboard } from "./clipboard.js";
import {
  type ConfiguredEndpoint,
  firstStepFor,
  hasStoredKey,
  matchConfiguredEndpoint,
} from "./connectStep.js";
import { isEscape } from "./keys.js";
import { color as palette } from "./theme.js";
import { truncateToWidth } from "./textWidth.js";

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
  | { kind: "base-url"; template: ProviderTemplate; id: string; existing?: ConfiguredEndpoint }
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
type CopilotAuthState =
  | { status: "starting" }
  | { status: "pending"; userCode: string; verificationUri: string }
  | { status: "error"; error: string };

export function ConnectWizard(props: ConnectWizardProps): React.ReactElement {
  const { existingIds, providers, onDone } = props;
  const [step, setStep] = React.useState<Step>({ kind: "pick-vendor" });
  const [error, setError] = React.useState<string | undefined>();
  const [copilot, setCopilot] = React.useState<CopilotAuthState>({ status: "starting" });
  /** Bumped by Enter on an error so the device grant can be retried. */
  const [retry, setRetry] = React.useState(0);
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
    const controller = new AbortController();
    let stale = false;
    setCopilot({ status: "starting" });
    setCopyState("idle");
    void (async () => {
      try {
        const code = await startCopilotDeviceFlow();
        if (stale) return;
        setCopilot({
          status: "pending",
          userCode: code.userCode,
          verificationUri: code.verificationUri,
        });
        const token = await pollCopilotDeviceFlow(code, { signal: controller.signal });
        if (stale) return;
        setStep({
          kind: "probe",
          template: copilotStep.template,
          id: copilotStep.id,
          baseURL: copilotStep.template.baseURL,
          apiKey: token.accessToken,
          existing: copilotStep.existing,
        });
      } catch (err) {
        if (stale) return;
        // A cancel closes the wizard; it is not an error to report.
        if (err instanceof CopilotAuthError && err.code === "cancelled") return;
        setCopilot({
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
    return () => {
      stale = true;
      controller.abort();
    };
  }, [copilotStep, retry]);

  // One probe decides the next screen: a provider that answers with a model
  // list gets the picker, one that cannot be listed is saved as configured.
  React.useEffect(() => {
    if (!probeStep) return;
    let stale = false;
    const { template, id, baseURL, apiKey, existing } = probeStep;
    void (async () => {
      let remote: RemoteModelInfo[] = [];
      try {
        remote = await listRemoteModels({ provider: template.provider, baseURL, apiKey });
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
        const models = existing?.models?.length
          ? existing.models
          : template.models?.length
            ? [...template.models]
            : [];
        if (models.length === 0) {
          setStep({
            kind: "model-input",
            template,
            id,
            baseURL,
            apiKey,
            existing,
            error: "The endpoint returned no model list; enter a model id.",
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
      setStep({ kind: "models", template, id, baseURL, apiKey, remote, existing });
    })();
    return () => {
      stale = true;
    };
  }, [probeStep]);

  if (step.kind === "pick-vendor") {
    return (
      <WizardFrame title="Connect provider" hint="Esc cancel">
        <Text dimColor>Select a vendor (or custom OpenAI / Claude protocol):</Text>
        <OptionList
          options={vendors.map((t) => {
            // Custom gateways are never matched: each pick creates a new one.
            const configured = matchConfiguredEndpoint(t, providers);
            const detail = t.requiresBaseURL
              ? "needs baseURL"
              : (t.description ?? t.provider);
            return {
              label: t.displayName,
              description: configured ? `✓ configured · ${detail}` : detail,
              value: t.id,
            };
          })}
          onPick={(id) => {
            const template = vendors.find((t) => t.id === id)!;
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
                setStep({ kind: "copilot-auth", template, id: endpointId, existing });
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

  if (step.kind === "base-url") {
    return (
      <WizardFrame title={`Connect · ${step.template.displayName}`} hint="Esc cancel">
        <Text>baseURL (required for custom gateways):</Text>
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

  if (step.kind === "copilot-auth") {
    return (
      <WizardFrame title={`Connect · ${step.template.displayName}`} hint="Esc cancel">
        {step.existing && (
          <Text dimColor>Re-authorizing replaces the GitHub token of {step.existing.id}.</Text>
        )}
        {copilot.status === "starting" && <Text dimColor>Requesting a GitHub code…</Text>}
        {copilot.status === "error" && (
          <>
            <Text color={palette.remove}>{copilot.error}</Text>
            <Text dimColor>Enter to retry · Esc cancel</Text>
          </>
        )}
        {copilot.status === "pending" && (
          <>
            <Text>Open this page and enter the code:</Text>
            <Text color={palette.accent}>{copilot.verificationUri}</Text>
            <Box marginY={1}>
              <Text bold>{copilot.userCode}</Text>
            </Box>
            {copyState === "ok" ? (
              <Text dimColor>Code copied to the clipboard.</Text>
            ) : copyState === "manual" ? (
              <Text dimColor>Copy it by hand — no clipboard helper found.</Text>
            ) : (
              <Text dimColor>Press c to copy the code</Text>
            )}
            <Text dimColor>Waiting for approval… · Esc cancel</Text>
          </>
        )}
      </WizardFrame>
    );
  }

  if (step.kind === "probe") {
    return (
      <WizardFrame title={`Connect · ${step.template.displayName}`}>
        <Text dimColor>
          {step.existing ? `Updating ${step.existing.id}…` : "Checking credentials…"}
        </Text>
      </WizardFrame>
    );
  }

  if (step.kind === "api-key") {
    const keepsCurrent = hasStoredKey(step.existing);
    return (
      <WizardFrame title={`Connect · ${step.template.displayName}`} hint="Esc cancel">
        {error && <Text color={palette.remove}>{error}</Text>}
        {step.existing && (
          <Text dimColor>
            Editing {step.existing.id}
            {keepsCurrent ? " · the stored key is kept" : ""}
          </Text>
        )}
        <Text>API key{keepsCurrent ? " (Enter keeps the current one)" : ""}:</Text>
        <FreeText
          mask
          allowEmpty={keepsCurrent}
          placeholder={keepsCurrent ? "current key kept" : "sk-…"}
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
        <Text dimColor>Enter to fetch models · Esc cancel</Text>
      </WizardFrame>
    );
  }

  if (step.kind === "model-input") {
    return (
      <WizardFrame title={`Connect · ${step.template.displayName}`} hint="Esc cancel">
        {step.error && <Text color={palette.remove}>{step.error}</Text>}
        <Text>Model id(s), comma-separated:</Text>
        <FreeText
          placeholder="model id"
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
                setStep({ ...step, error: "Could not save the provider." });
              }
            })();
          }}
        />
        <Text dimColor>Enter to save · Esc cancel</Text>
      </WizardFrame>
    );
  }

  if (step.kind === "models") {
    const options = step.remote.slice(0, 40).map((m) => {
      const bits = [
        m.contextWindowMax
          ? m.contextWindowMax >= 1000
            ? `${Math.round(m.contextWindowMax / 1000)}k`
            : String(m.contextWindowMax)
          : undefined,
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
        title={`Connect · ${step.template.displayName}`}
        hint={canReauthorize ? "Space toggle · r re-authorize · Enter save" : "Space toggle · Enter save"}
      >
        {error && <Text color={palette.remove}>{error}</Text>}
        {step.existing && <Text dimColor>Editing {step.existing.id}</Text>}
        <Text>Enable models (at least one):</Text>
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
              setError("Select at least one model");
              return;
            }
            setStep({ kind: "saving" });
            try {
              await savePreset(
                step.id,
                step.template,
                step.baseURL,
                step.apiKey,
                picked,
                step.remote,
              );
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

  return (
    <WizardFrame title="Connect provider">
      <Text dimColor>Saving…</Text>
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
  await upsertUserProvider(id, preset);
  const primary = models[0]!;
  await setUserActiveEndpoint({
    providerId: id,
    provider: preset.provider,
    model: preset.model,
    smallModel: preset.smallModel,
    baseURL: preset.baseURL,
    apiKey: preset.apiKey,
    apiStyle: preset.apiStyle,
    bedrockApi: preset.bedrockApi,
    headers: preset.headers,
    contextWindow: modelCapabilities[primary]?.contextWindow,
  });
}

function WizardFrame({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}): React.ReactElement {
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
      {start > 0 ? <Text dimColor>  ↑ {start} more</Text> : null}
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
      {start + WINDOW < options.length ? <Text dimColor>  ↓ {options.length - start - WINDOW} more</Text> : null}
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
    const preset = new Set(
      options
        .map((o, i) => (initial?.includes(o.value) ? i : -1))
        .filter((i) => i >= 0),
    );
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
      void onPick(
        options.filter((_, i) => checked.has(i)).map((o) => o.value),
      );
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
      {start > 0 ? <Text dimColor>  ↑ {start} more</Text> : null}
      {visible.map((opt, vi) => {
        const i = start + vi;
        return (
          <Text key={opt.value} inverse={i === cursor} wrap="truncate-end">
            {truncateToWidth(
              `${i === cursor ? "▶" : " "} ${checked.has(i) ? "[x]" : "[ ]"} ${opt.label}`,
              width,
            )}
          </Text>
        );
      })}
      {start + WINDOW < options.length ? <Text dimColor>  ↓ {options.length - start - WINDOW} more</Text> : null}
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
  return (
    <Text>
      › {shown.length === 0 ? <Text dimColor>{placeholder ?? ""}</Text> : shown}
    </Text>
  );
}

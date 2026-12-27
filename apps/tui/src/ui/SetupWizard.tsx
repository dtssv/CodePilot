// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
/**
 * First-run setup guide (`/setup`, auto-opened once on first launch). Three
 * optional, skippable steps: provider (the `/connect` flow, required to chat),
 * search (web_search backend; automatic keyless pool default/skip), image_gen
 * (baseURL + key, or disabled). On close the caller stamps `onboardedAt` so it
 * never reopens; settings persist to `~/.codepilot/config.json`.
 */

import type { SearchEngineTemplate, WebSearchProvider } from "@codepilot/core";
import { Box, useInput } from "ink";
import React from "react";
import { tuiConfigRpc } from "../configRpc.js";
import { t } from "../i18n.js";
import { ConnectWizard } from "./ConnectWizard.js";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import { color as palette } from "./theme.js";

export interface SetupWizardProps {
  /** Existing provider ids, forwarded to the embedded ConnectWizard. */
  existingIds: string[];
  /** Provider presets, forwarded so an already-authorized Copilot endpoint is reused. */
  providers?: Record<string, unknown>;
  /** True when at least one provider is already configured, so the provider
   * step can be offered as "skip (already connected)". */
  hasProvider: boolean;
  /** Called when the embedded provider step connects a provider, so the caller
   * can activate it (same handling as the standalone `/connect`). */
  onProviderConnected: (result: { id: string; model: string }) => void;
  /** Called when the whole guide finishes (completed or skipped). `summary`
   * lists the human-readable outcome lines to show as a notice. */
  onDone: (summary: string[]) => void;
}

type SearchChoice = {
  provider: WebSearchProvider;
  label: string;
  description: string;
  needsKey: boolean;
  /** Collect a URL template instead of a bare API key (the `custom` backend). */
  custom?: boolean;
  envVar?: string;
  signupUrl?: string;
};

// Fixed endpoints of the search step: the automatic keyless default and the hand-written
// custom template. Ready-made keyed engines come from the catalog at runtime.
const BASE_SEARCH_CHOICES: readonly SearchChoice[] = [
  {
    provider: "duckduckgo",
    label: "Automatic keyless pool (default)",
    description: "structured keyless APIs first, keyed providers when configured, DuckDuckGo/Bing HTML last",
    needsKey: false,
  },
  {
    provider: "custom",
    label: "Custom (any JSON search API)",
    description: "paste a URL template — Baidu, Bing, self-hosted…",
    needsKey: false,
    custom: true,
  },
];

type Step =
  | { kind: "welcome" }
  | { kind: "provider" }
  | { kind: "search-pick" }
  | { kind: "search-engine-key"; engine: SearchEngineTemplate }
  | { kind: "search-custom-url" }
  | { kind: "search-custom-header"; url: string }
  | { kind: "image-ask" }
  | { kind: "image-base-url" }
  | { kind: "image-key"; baseURL: string }
  | { kind: "image-model"; baseURL: string; apiKey: string }
  | { kind: "saving" };

export function SetupWizard(props: SetupWizardProps): React.ReactElement {
  const { existingIds, providers, hasProvider, onProviderConnected, onDone } = props;
  const [step, setStep] = React.useState<Step>({ kind: "welcome" });
  const [error, setError] = React.useState<string | undefined>();
  const [engines, setEngines] = React.useState<SearchEngineTemplate[]>([]);
  const summary = React.useRef<string[]>([]);

  // Load the ready-made search engines (bundled + GitHub catalog) once; the
  // picker shows them alongside the keyless default and the custom template.
  React.useEffect(() => {
    let alive = true;
    void Promise.resolve()
      .then(() => tuiConfigRpc().searchEngines())
      .then((list) => {
        if (alive) setEngines(list);
      })
      .catch(() => {
        /* best-effort; picker still offers default + custom */
      });
    return () => {
      alive = false;
    };
  }, []);

  // Finish immediately, stamping a "skipped" summary unless steps already ran.
  const finishNow = React.useCallback(() => {
    setStep({ kind: "saving" });
    onDone(summary.current.length ? summary.current : [t("Setup skipped — run /setup anytime")]);
  }, [onDone]);

  // Esc at any point skips the current step forward (never cancels the whole
  // guide destructively — skipping is a valid, expected outcome).
  const advance = React.useCallback(
    (from: Step["kind"]) => {
      if (from === "provider") setStep({ kind: "search-pick" });
      else if (from === "search-pick" || from === "search-engine-key") setStep({ kind: "image-ask" });
      else if (from === "image-ask" || from === "image-base-url" || from === "image-key" || from === "image-model") {
        setStep({ kind: "saving" });
        onDone(summary.current.length ? summary.current : [t("Setup skipped")]);
      }
    },
    [onDone],
  );

  // Welcome
  if (step.kind === "welcome") {
    return <WelcomeStep finishNow={finishNow} setStep={setStep} />;
  }

  // Provider (embedded ConnectWizard)
  if (step.kind === "provider") {
    return (
      <ProviderStep
        existingIds={existingIds}
        providers={providers}
        hasProvider={hasProvider}
        advance={advance}
        onProviderConnected={onProviderConnected}
        summary={summary}
        setStep={setStep}
      />
    );
  }

  // Web search backend
  if (step.kind === "search-pick") {
    return <SearchPickStep engines={engines} summary={summary} advance={advance} setStep={setStep} setError={setError} />;
  }

  if (step.kind === "search-engine-key") {
    return <SearchEngineKeyStep step={step} error={error} summary={summary} advance={advance} setError={setError} setStep={setStep} />;
  }

  // Custom search template
  if (step.kind === "search-custom-url") {
    return <SearchCustomUrlStep summary={summary} advance={advance} setStep={setStep} />;
  }

  if (step.kind === "search-custom-header") {
    return <SearchCustomHeaderStep step={step} error={error} summary={summary} setError={setError} setStep={setStep} />;
  }

  // Image generation
  if (step.kind === "image-ask") {
    return <ImageAskStep summary={summary} advance={advance} setStep={setStep} />;
  }

  if (step.kind === "image-base-url") {
    return <ImageBaseUrlStep summary={summary} advance={advance} setStep={setStep} />;
  }

  if (step.kind === "image-key") {
    return <ImageKeyStep step={step} error={error} summary={summary} advance={advance} setStep={setStep} />;
  }

  if (step.kind === "image-model") {
    return <ImageModelStep step={step} error={error} summary={summary} setError={setError} setStep={setStep} onDone={onDone} />;
  }

  return (
    <WizardFrame title={t("Setup")}>
      <Text dimColor>{t("Saving…")}</Text>
    </WizardFrame>
  );
}

type SetStep = React.Dispatch<React.SetStateAction<Step>>;
type SetError = React.Dispatch<React.SetStateAction<string | undefined>>;
type SummaryRef = { current: string[] };
type Advance = (from: Step["kind"]) => void;

function WelcomeStep({ finishNow, setStep }: { finishNow: () => void; setStep: SetStep }): React.ReactElement {
  return (
    <WizardFrame title={t("Welcome to CodePilot")} hint={t("Esc skip all")}>
      <Text>{t("Let's get you set up in 3 quick, optional steps:")}</Text>
      <Box flexDirection="column" marginTop={1} marginBottom={1}>
        <Text dimColor> 1. {t("Provider — connect a model (needed to chat)")}</Text>
        <Text dimColor> 2. {t("Web search — keyless default, or a stronger backend")}</Text>
        <Text dimColor> 3. {t("Image generation — off by default, opt in here")}</Text>
      </Box>
      <Text dimColor>{t("Each step can be skipped with Esc. You can re-run this anytime with /setup.")}</Text>
      <Box marginTop={1}>
        <OptionList
          options={[
            { label: t("Start setup"), value: "start" },
            { label: t("Skip all (I'll configure later)"), value: "skip" },
          ]}
          onEscape={finishNow}
          onPick={(v) => (v === "skip" ? finishNow() : setStep({ kind: "provider" }))}
        />
      </Box>
    </WizardFrame>
  );
}

function ProviderStep({
  existingIds,
  providers,
  hasProvider,
  advance,
  onProviderConnected,
  summary,
  setStep,
}: {
  existingIds: string[];
  providers: SetupWizardProps["providers"];
  hasProvider: boolean;
  advance: Advance;
  onProviderConnected: SetupWizardProps["onProviderConnected"];
  summary: SummaryRef;
  setStep: SetStep;
}): React.ReactElement {
  return (
    <WizardFrame title={t("Setup · 1/3 provider")} hint={hasProvider ? t("Esc skip (already connected)") : t("Esc skip")}>
      <Text dimColor>{t("Connect a model provider (API key). You can skip and run /connect later.")}</Text>
      <ConnectWizard
        existingIds={existingIds}
        providers={providers}
        onDone={(result) => {
          if (result.cancelled || !result.id) {
            advance("provider");
            return;
          }
          onProviderConnected({ id: result.id, model: result.model });
          summary.current.push(`${t("Provider →")} ${result.id} · ${result.model}`);
          setStep({ kind: "search-pick" });
        }}
      />
    </WizardFrame>
  );
}

function SearchPickStep({
  engines,
  summary,
  advance,
  setStep,
  setError,
}: {
  engines: SearchEngineTemplate[];
  summary: SummaryRef;
  advance: Advance;
  setStep: SetStep;
  setError: SetError;
}): React.ReactElement {
  // Default + catalog engines + the hand-written custom template.
  const defaultChoice = BASE_SEARCH_CHOICES[0]!;
  const customChoice = BASE_SEARCH_CHOICES[1]!;
  const options = [
    {
      label: t(defaultChoice.label),
      description: t(defaultChoice.description),
      value: "auto",
    },
    ...engines.map((e) => ({
      label: e.displayName,
      description: e.description ?? "",
      value: `engine:${e.id}`,
    })),
    {
      label: t(customChoice.label),
      description: t(customChoice.description),
      value: "custom",
    },
  ];
  return (
    <WizardFrame title={t("Setup · 2/3 web search")} hint={t("Esc keep default")}>
      <Text dimColor>
        {t("The automatic pool uses structured keyless search APIs before HTML scraping. Pick a ready-made engine (some need a free key) or keep the default:")}
      </Text>
      <OptionList
        options={options}
        onEscape={() => {
          summary.current.push(t("Search → automatic keyless pool (default)"));
          advance("search-pick");
        }}
        onPick={(value) => {
          if (value === "custom") {
            setStep({ kind: "search-custom-url" });
            return;
          }
          if (value === "auto") {
            // Leave config untouched; auto mode already uses the keyless pool.
            summary.current.push(t("Search → automatic keyless pool (default)"));
            setStep({ kind: "image-ask" });
            return;
          }
          const id = value.slice("engine:".length);
          const engine = engines.find((e) => e.id === id);
          if (!engine) {
            setStep({ kind: "image-ask" });
            return;
          }
          if (engine.needsKey) {
            setStep({ kind: "search-engine-key", engine });
            return;
          }
          // Keyless catalog engine → write its template straight away.
          void (async () => {
            setStep({ kind: "saving" });
            try {
              await tuiConfigRpc().setWebSearch({
                provider: "custom",
                engineId: engine.id,
                custom: engine.template,
              });
              summary.current.push(`${t("Search →")} ${engine.displayName}`);
              setStep({ kind: "image-ask" });
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
              setStep({ kind: "search-pick" });
            }
          })();
        }}
      />
    </WizardFrame>
  );
}

function SearchEngineKeyStep({
  step,
  error,
  summary,
  advance,
  setError,
  setStep,
}: {
  step: Extract<Step, { kind: "search-engine-key" }>;
  error: string | undefined;
  summary: SummaryRef;
  advance: Advance;
  setError: SetError;
  setStep: SetStep;
}): React.ReactElement {
  const { engine } = step;
  return (
    <WizardFrame title={`${t("Setup · 2/3 ·")} ${engine.displayName}`} hint={t("Esc skip this backend")}>
      {error && <Text color={palette.remove}>{error}</Text>}
      <Text dimColor>
        {engine.signupUrl ? t("Get a key at {url}. ", { url: engine.signupUrl }) : ""}
        {t("Paste it below, or press Esc to keep the automatic keyless pool.")}
        {engine.keyEnvVar ? t("(You can also set {env} in your shell.)", { env: engine.keyEnvVar }) : ""}
      </Text>
      <Text>{t("API key:")}</Text>
      <FreeText
        mask
        placeholder={t("paste key…")}
        onEscape={() => {
          summary.current.push(t("Search → automatic keyless pool (default)"));
          advance("search-engine-key");
        }}
        onSubmit={(apiKey) => {
          void (async () => {
            setError(undefined);
            setStep({ kind: "saving" });
            try {
              await tuiConfigRpc().setWebSearch({
                provider: "custom",
                engineId: engine.id,
                custom: engine.template,
                apiKey,
              });
              summary.current.push(`${t("Search →")} ${engine.displayName}`);
              setStep({ kind: "image-ask" });
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
              setStep({ kind: "search-engine-key", engine });
            }
          })();
        }}
      />
    </WizardFrame>
  );
}

function SearchCustomUrlStep({ summary, advance, setStep }: { summary: SummaryRef; advance: Advance; setStep: SetStep }): React.ReactElement {
  return (
    <WizardFrame title={t("Setup · 2/3 · custom search")} hint={t("Esc keep default")}>
      <Text dimColor>
        {t("Paste a search URL template. Use")} {"{query}"} {t("for the search text (also {max} {language} {region}), and {vars} for secrets. Example:")}
      </Text>
      <Text dimColor>
        {" "}
        https://api.example.com/search?q={"{query}"}&amp;key=${"{MY_KEY}"}
      </Text>
      <Text>{t("URL template:")}</Text>
      <FreeText
        placeholder="https://…?q={query}"
        onEscape={() => {
          summary.current.push(t("Search → automatic keyless pool (default)"));
          advance("search-pick");
        }}
        onSubmit={(url) => setStep({ kind: "search-custom-header", url })}
      />
    </WizardFrame>
  );
}

function SearchCustomHeaderStep({
  step,
  error,
  summary,
  setError,
  setStep,
}: {
  step: Extract<Step, { kind: "search-custom-header" }>;
  error: string | undefined;
  summary: SummaryRef;
  setError: SetError;
  setStep: SetStep;
}): React.ReactElement {
  const saveCustom = (header: string) => {
    void (async () => {
      setError(undefined);
      setStep({ kind: "saving" });
      try {
        const trimmed = header.trim();
        // "Name: value" → a single header; blank → none.
        const headers: Record<string, string> = {};
        if (trimmed) {
          const idx = trimmed.indexOf(":");
          if (idx > 0) headers[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
        }
        await tuiConfigRpc().setWebSearch({
          provider: "custom",
          custom: {
            url: step.url,
            ...(Object.keys(headers).length ? { headers } : {}),
          },
        });
        summary.current.push(t("Search → custom JSON API"));
        setStep({ kind: "image-ask" });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setStep({ kind: "search-custom-header", url: step.url });
      }
    })();
  };
  return (
    <WizardFrame title={t("Setup · 2/3 · custom search")} hint={t("Enter to skip header · Esc default")}>
      {error && <Text color={palette.remove}>{error}</Text>}
      <Text dimColor>{t('Optional auth header as "Name: value" (e.g. Authorization: Bearer ${MY_KEY}). Leave blank if the URL already carries the key.')}</Text>
      <Text>{t("Header:")}</Text>
      <FreeText allowEmpty placeholder="Authorization: Bearer ${MY_KEY}" onEscape={() => saveCustom("")} onSubmit={saveCustom} />
      <Box marginTop={1}>
        <Text dimColor>{t("Tip: for non-trivial response shapes (resultsPath / field mapping), edit webSearch.custom in ~/.codepilot/config.json.")}</Text>
      </Box>
    </WizardFrame>
  );
}

function ImageAskStep({ summary, advance, setStep }: { summary: SummaryRef; advance: Advance; setStep: SetStep }): React.ReactElement {
  return (
    <WizardFrame title={t("Setup · 3/3 image generation")} hint={t("Esc skip (stays off)")}>
      <Text dimColor>
        {t("Image generation is off by default. Enable it by pointing at an image-model endpoint (OpenAI-compatible). Skip to leave it disabled.")}
      </Text>
      <OptionList
        options={[
          { label: t("Enable image generation"), value: "enable" },
          { label: t("Skip (keep disabled)"), value: "skip" },
        ]}
        onEscape={() => {
          summary.current.push(t("Image generation → disabled"));
          advance("image-ask");
        }}
        onPick={(v) => {
          if (v === "skip") {
            summary.current.push(t("Image generation → disabled"));
            advance("image-ask");
            return;
          }
          setStep({ kind: "image-base-url" });
        }}
      />
    </WizardFrame>
  );
}

function ImageBaseUrlStep({ summary, advance, setStep }: { summary: SummaryRef; advance: Advance; setStep: SetStep }): React.ReactElement {
  return (
    <WizardFrame title={t("Setup · 3/3 · image endpoint")} hint={t("Esc skip")}>
      <Text>{t("Image API baseURL:")}</Text>
      <FreeText
        placeholder="https://api.openai.com/v1"
        onEscape={() => {
          summary.current.push(t("Image generation → disabled"));
          advance("image-base-url");
        }}
        onSubmit={(baseURL) => setStep({ kind: "image-key", baseURL })}
      />
    </WizardFrame>
  );
}

function ImageKeyStep({
  step,
  error,
  summary,
  advance,
  setStep,
}: {
  step: Extract<Step, { kind: "image-key" }>;
  error: string | undefined;
  summary: SummaryRef;
  advance: Advance;
  setStep: SetStep;
}): React.ReactElement {
  return (
    <WizardFrame title={t("Setup · 3/3 · image endpoint")} hint={t("Esc skip")}>
      {error && <Text color={palette.remove}>{error}</Text>}
      <Text>{t("Image API key:")}</Text>
      <FreeText
        mask
        placeholder="sk-…"
        onEscape={() => {
          summary.current.push(t("Image generation → disabled"));
          advance("image-key");
        }}
        onSubmit={(apiKey) => setStep({ kind: "image-model", baseURL: step.baseURL, apiKey })}
      />
    </WizardFrame>
  );
}

function ImageModelStep({
  step,
  error,
  summary,
  setError,
  setStep,
  onDone,
}: {
  step: Extract<Step, { kind: "image-model" }>;
  error: string | undefined;
  summary: SummaryRef;
  setError: SetError;
  setStep: SetStep;
  onDone: SetupWizardProps["onDone"];
}): React.ReactElement {
  const { baseURL, apiKey } = step;
  const saveImage = (model: string) => {
    void (async () => {
      setError(undefined);
      setStep({ kind: "saving" });
      try {
        await tuiConfigRpc().setImageGen({
          baseURL,
          apiKey,
          ...(model.trim() ? { model: model.trim() } : {}),
          enabled: true,
        });
        summary.current.push(t("Image generation → enabled"));
        onDone(summary.current);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        setStep({ kind: "image-model", baseURL, apiKey });
      }
    })();
  };
  return (
    <WizardFrame title={t("Setup · 3/3 · image model")} hint={t("Enter to accept default · Esc default")}>
      {error && <Text color={palette.remove}>{error}</Text>}
      <Text dimColor>{t("Model id (blank = gpt-image-1):")}</Text>
      <FreeText allowEmpty placeholder="gpt-image-1" onEscape={() => saveImage("")} onSubmit={saveImage} />
    </WizardFrame>
  );
}

function WizardFrame({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }): React.ReactElement {
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={palette.accent} paddingX={1}>
      <Box>
        <Text bold color={palette.accent}>
          /setup{" "}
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
  onEscape,
}: {
  options: Array<{ label: string; description?: string; value: string }>;
  onPick(value: string): void;
  onEscape?(): void;
}): React.ReactElement {
  const [cursor, setCursor] = React.useState(0);
  useInput((input, key) => {
    if (isEscape(input, key)) {
      onEscape?.();
      return;
    }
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
  return (
    <Box flexDirection="column">
      {options.map((opt, i) => (
        <Text key={opt.value} inverse={i === cursor}>
          {i === cursor ? "▶ " : "  "}
          {i + 1}. {opt.label}
          {opt.description ? <Text dimColor> — {opt.description}</Text> : null}
        </Text>
      ))}
    </Box>
  );
}

function FreeText({
  onSubmit,
  placeholder,
  mask,
  allowEmpty,
  onEscape,
}: {
  onSubmit(text: string): void;
  placeholder?: string;
  mask?: boolean;
  allowEmpty?: boolean;
  onEscape?(): void;
}): React.ReactElement {
  const [value, setValue] = React.useState("");
  useInput((input, key) => {
    if (isEscape(input, key)) {
      onEscape?.();
      return;
    }
    if (key.return) {
      const text = value.trim();
      if (!text && !allowEmpty) return;
      onSubmit(value);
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

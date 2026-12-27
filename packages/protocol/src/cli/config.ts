import {
  configJsonSchema,
  mcpJsonSchema,
  loadConfigWithSources,
  type IgnoredSetting,
  listSelectableModels,
  templateToPreset,
  listProviderTemplates,
  persistDiscoveredLocalRuntimes,
  redactApiKey,
  upsertUserProvider,
  deleteUserProvider,
  setUserActiveEndpoint,
  type ProviderPreset,
  type ResolvedCodepilotConfig,
} from "@codepilot/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function configHelp(): string {
  return `codepilot config — manage user providers (~/.codepilot/config.json)

Usage:
  codepilot config show
  codepilot config doctor [--json]
  codepilot config providers
  codepilot config templates
  codepilot config add <id> --provider openai|anthropic|copilot
                          [--base-url URL] [--api-key KEY] [--model M]
                          [--small-model M] [--models m1,m2] [--display-name N]
                          [--from-template TEMPLATE_ID] [--use]
  codepilot config remove <id>
  codepilot config use <id> [--model M]
  codepilot config schema [config|mcp] [--out DIR]
                          write editor JSON schemas for config.json/mcp.json
`;
}

const IGNORED_REASONS: Record<IgnoredSetting["reason"], string> = {
  "user-only": "only your own config can set this",
  untrusted: "applies once the project is trusted",
  invalid: "invalid value",
  "env-reference": "project files cannot read environment variables",
  "name-taken": "you already have a server with this name",
};

export async function cmdConfig(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const sub = positional[0] ?? "show";
  const cwd = typeof flags.cwd === "string" ? resolve(flags.cwd) : process.cwd();

  switch (sub) {
    case "help":
    case "--help":
      process.stdout.write(`${configHelp()}\n`);
      return 0;
    case "schema":
      return runSchemaSubcommand(positional, flags);
    case "doctor":
      return runDoctorSubcommand(cwd, flags);
    case "show":
      return runShowSubcommand(cwd);
    case "providers":
      return runProvidersSubcommand(cwd);
    case "templates":
      return runTemplatesSubcommand();
    case "add":
      return runAddSubcommand(positional, flags);
    case "remove":
    case "rm":
    case "delete":
      return runRemoveSubcommand(positional);
    case "use":
      return runUseSubcommand(positional, flags, cwd);
    default:
      process.stderr.write(`unknown config subcommand: ${sub}\n\n${configHelp()}`);
      return 2;
  }
}

function runSchemaSubcommand(positional: string[], flags: Record<string, string | boolean>): number {
  // Generate editor-consumable JSON schemas from the live zod schemas — never
  // hand-maintained, so they cannot drift from what the loader accepts. Writes
  // into ~/.codepilot/schemas/ (or --out DIR) and prints the `$schema` lines to
  // paste into config/mcp files.
  const which = positional[1] ?? "all";
  const outDir = typeof flags.out === "string" ? resolve(flags.out) : join(homedir(), ".codepilot", "schemas");
  const targets: Array<[string, () => Record<string, unknown>]> = [];
  if (which === "config" || which === "all") targets.push(["config.schema.json", configJsonSchema]);
  if (which === "mcp" || which === "all") targets.push(["mcp.schema.json", mcpJsonSchema]);
  if (targets.length === 0) {
    process.stderr.write(`unknown schema target: ${which} (expected config|mcp)\n`);
    return 2;
  }
  mkdirSync(outDir, { recursive: true });
  for (const [name, gen] of targets) {
    const dest = join(outDir, name);
    writeFileSync(dest, `${JSON.stringify(gen(), null, 2)}\n`, "utf-8");
    process.stdout.write(`wrote ${dest}\n`);
  }
  process.stdout.write(
    "\nReference them for editor validation/completion:\n" +
      `  config.json:  "$schema": "${join(outDir, "config.schema.json")}"\n` +
      `  mcp.json:     "$schema": "${join(outDir, "mcp.schema.json")}"\n` +
      "\nNote: cross-field rules (.refine invariants) are enforced by the loader\n" +
      "at runtime and intentionally do not appear in the JSON schemas.\n",
  );
  return 0;
}

async function runDoctorSubcommand(cwd: string, flags: Record<string, string | boolean>): Promise<number> {
  type Row = {
    level: "ok" | "warn" | "error";
    name: string;
    detail: string;
    remediation?: string | undefined;
  };
  const rows: Row[] = [];
  let loaded: Awaited<ReturnType<typeof loadConfigWithSources>> | null = null;
  try {
    loaded = await loadConfigWithSources(cwd);
  } catch (err) {
    rows.push({
      level: "error",
      name: "config",
      detail: err instanceof Error ? err.message : String(err),
      remediation: "fix the reported config layer, then rerun `codepilot config doctor`",
    });
  }
  if (loaded) {
    const { config, sources, projectTrust } = loaded;
    rows.push({
      level: "ok",
      name: "config",
      detail: `valid · provider=${config.provider ?? "-"} · model=${config.model ?? "-"}`,
    });
    rows.push({
      level: "ok",
      name: "sources",
      detail: sources.map((s) => (s.source ? `${s.name}=${s.source}` : s.name)).join(" · "),
    });
    if (projectTrust?.resourcesPresent) {
      rows.push({
        level: projectTrust.trusted ? "ok" : "warn",
        name: "project-trust",
        detail: projectTrust.trusted
          ? "trusted; project config and resources are loaded"
          : `${projectTrust.undecided ? "undecided" : "not trusted"}; only the project's deny and ask rules are loaded`,
        ...(projectTrust.trusted
          ? {}
          : {
              remediation: "open the project in CodePilot and trust it, or run /trust",
            }),
      });
    }
    for (const { source, settings } of loaded.ignoredProjectSettings) {
      rows.push({
        level: "warn",
        name: "ignored-settings",
        detail: `${source}: ${settings.map((s) => `${s.path} (${IGNORED_REASONS[s.reason]})`).join(", ")}`,
      });
    }
    if (!config.provider || !config.model) {
      rows.push({
        level: "error",
        name: "active-model",
        detail: `provider=${config.provider ?? "missing"} · model=${config.model ?? "missing"}`,
        remediation: "run `codepilot config templates` and `codepilot config add <id> --from-template <template> --use`",
      });
    } else {
      rows.push({
        level: "ok",
        name: "active-model",
        detail: `${config.provider} · ${config.model}`,
      });
    }
    const activeId = (
      config as ResolvedCodepilotConfig & {
        activeProvider?: string | undefined;
      }
    ).activeProvider;
    const activePreset = activeId ? config.providers?.[activeId] : undefined;
    const hasCredential = Boolean(config.apiKey || activePreset?.apiKey);
    rows.push({
      level: hasCredential ? "ok" : "warn",
      name: "credentials",
      detail: hasCredential
        ? `credential present${activeId ? ` for ${activeId}` : " for flattened active provider"}`
        : "no api key visible on the active flattened provider",
      ...(hasCredential
        ? {}
        : {
            remediation: "set apiKey through `codepilot config add` or an env interpolation supported by your config",
          }),
    });
    rows.push({
      level: "ok",
      name: "extensions",
      detail: `mcpServers=${Object.keys(config.mcpServers ?? {}).length} · hooks=${Object.keys(config.hooks ?? {}).length} · providers=${Object.keys(config.providers ?? {}).length}`,
    });
  }
  const errors = rows.filter((r) => r.level === "error").length;
  const warnings = rows.filter((r) => r.level === "warn").length;
  if (flags.json === true) {
    process.stdout.write(`${JSON.stringify({ ok: errors === 0, errors, warnings, rows }, null, 2)}\n`);
  } else {
    for (const row of rows) {
      const mark = row.level === "ok" ? "✓" : row.level === "warn" ? "!" : "✗";
      process.stdout.write(`${mark} ${row.name}: ${row.detail}\n`);
      if (row.remediation) process.stdout.write(`  fix: ${row.remediation}\n`);
    }
    process.stdout.write(`doctor: ${errors} error(s), ${warnings} warning(s)\n`);
  }
  return errors === 0 ? 0 : 1;
}

async function runShowSubcommand(cwd: string): Promise<number> {
  const { config, sources } = await loadConfigWithSources(cwd);
  const { hasApiKey, apiKeyHint } = redactApiKey(config.apiKey);
  const out = {
    active: {
      provider: config.provider,
      model: config.model,
      smallModel: config.smallModel,
      baseURL: config.baseURL,
      hasApiKey,
      apiKeyHint,
      activeProvider: (
        config as ResolvedCodepilotConfig & {
          activeProvider?: string | undefined;
        }
      ).activeProvider,
    },
    providers: Object.fromEntries(
      Object.entries(config.providers ?? {}).map(([id, p]) => {
        const red = redactApiKey(p.apiKey);
        return [
          id,
          {
            ...p,
            apiKey: undefined,
            hasApiKey: red.hasApiKey,
            apiKeyHint: red.apiKeyHint,
          },
        ];
      }),
    ),
    selectableModels: listSelectableModels(config),
    sources: sources.map((s) => ({ name: s.name, source: s.source })),
  };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

async function runProvidersSubcommand(cwd: string): Promise<number> {
  await persistDiscoveredLocalRuntimes().catch(() => []);
  const { config } = await loadConfigWithSources(cwd);
  const providers = config.providers ?? {};
  if (Object.keys(providers).length === 0) {
    process.stdout.write("(no providers configured — try `codepilot config templates`)\n");
    return 0;
  }
  for (const [id, p] of Object.entries(providers)) {
    const red = redactApiKey(p.apiKey);
    const key = red.hasApiKey ? ` key=···${red.apiKeyHint}` : " key=-";
    process.stdout.write(`${id}\t${p.provider}\t${p.displayName ?? ""}\tmodel=${p.model ?? "-"}${key}${p.baseURL ? `\t${p.baseURL}` : ""}\n`);
  }
  return 0;
}

async function runTemplatesSubcommand(): Promise<number> {
  await persistDiscoveredLocalRuntimes().catch(() => []);
  const templates = await listProviderTemplates();
  for (const t of templates) {
    process.stdout.write(
      `${t.id}\t${t.displayName}\t${t.provider}` +
        (t.baseURL ? `\t${t.baseURL}` : "") +
        (t.models?.length ? `\t[${t.models.join(", ")}]` : "") +
        (t.description ? `\t${t.description}` : "") +
        "\n",
    );
  }
  return 0;
}

async function runAddSubcommand(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const id = positional[1];
  if (!id) {
    process.stderr.write("usage: codepilot config add <id> [...flags]\n");
    return 2;
  }
  let preset: ProviderPreset;
  const fromTemplate = typeof flags["from-template"] === "string" ? flags["from-template"] : undefined;
  if (fromTemplate) {
    const tmpl = (await listProviderTemplates()).find((t) => t.id === fromTemplate);
    if (!tmpl) {
      process.stderr.write(`unknown template: ${fromTemplate}\n`);
      return 2;
    }
    preset = templateToPreset(tmpl);
  } else {
    const provider = flags.provider;
    if (provider !== "openai" && provider !== "anthropic" && provider !== "copilot") {
      process.stderr.write("config add requires --provider openai|anthropic|copilot (or --from-template)\n");
      return 2;
    }
    preset = { provider };
  }
  if (typeof flags["base-url"] === "string") preset.baseURL = flags["base-url"];
  if (typeof flags["api-key"] === "string") preset.apiKey = flags["api-key"];
  if (typeof flags.model === "string") preset.model = flags.model;
  if (typeof flags["small-model"] === "string") preset.smallModel = flags["small-model"];
  if (typeof flags["display-name"] === "string") preset.displayName = flags["display-name"];
  if (typeof flags.models === "string") {
    preset.models = flags.models
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (!preset.displayName) preset.displayName = id;
  await upsertUserProvider(id, preset);
  if (flags.use === true) {
    await setUserActiveEndpoint({
      providerId: id,
      provider: preset.provider,
      model: preset.model,
      smallModel: preset.smallModel,
      baseURL: preset.baseURL,
      apiKey: preset.apiKey,
      bedrockApi: preset.bedrockApi,
    });
  }
  process.stdout.write(`ok: provider "${id}" saved${flags.use === true ? " (active)" : ""}\n`);
  return 0;
}

async function runRemoveSubcommand(positional: string[]): Promise<number> {
  const id = positional[1];
  if (!id) {
    process.stderr.write("usage: codepilot config remove <id>\n");
    return 2;
  }
  await deleteUserProvider(id);
  process.stdout.write(`ok: provider "${id}" removed\n`);
  return 0;
}

async function runUseSubcommand(positional: string[], flags: Record<string, string | boolean>, cwd: string): Promise<number> {
  const id = positional[1];
  if (!id) {
    process.stderr.write("usage: codepilot config use <id> [--model M]\n");
    return 2;
  }
  const { config } = await loadConfigWithSources(cwd);
  let preset = config.providers?.[id];
  if (!preset) {
    const tmpl = (await listProviderTemplates()).find((t) => t.id === id);
    if (!tmpl) {
      process.stderr.write(`unknown provider: ${id}\n`);
      return 2;
    }
    preset = templateToPreset(tmpl);
    await upsertUserProvider(id, preset);
  }
  const model = (typeof flags.model === "string" ? flags.model : undefined) ?? preset.model;
  await setUserActiveEndpoint({
    providerId: id,
    provider: preset.provider,
    model,
    smallModel: preset.smallModel,
    baseURL: preset.baseURL,
    apiKey: preset.apiKey,
    bedrockApi: preset.bedrockApi,
  });
  process.stdout.write(`ok: active → ${id}${model ? ` · ${model}` : ""}\n`);
  return 0;
}

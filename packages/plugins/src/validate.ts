// Offline plugin validation: the static scan behind `codepilot plugin
// validate`. Everything here is execution-free — the plugin's code never
// runs, its modules are read as text at most. The checks reuse the same
// schemas and capability logic the loader enforces, plus the authoring traps
// the loader tolerates silently: matchers that fall back to exact-match
// because the regex does not compile, secondary handlers the dispatch order
// drops without a word, duplicate section names that override by position.

import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describePluginCapabilities, pluginPermissionReport } from "./capabilities.js";
import { parsePluginManifest } from "./manifestSchema.js";
import { isPluginRealPathInside, resolvePluginRelativePath } from "./pluginPath.js";
import type { PluginCapabilityReport, PluginManifest, PluginPermissionReport } from "./types.js";

export interface PluginValidationIssue {
  severity: "error" | "warning";
  /** Machine-stable code for programmatic consumers. */
  code: string;
  message: string;
  /** Where in the manifest the issue lives, e.g. hooks.PermissionCheck[0]. */
  where?: string | undefined;
}

export interface PluginValidationReport {
  path: string;
  pluginName?: string | undefined;
  /** True when no error-severity issue was found. */
  ok: boolean;
  issues: PluginValidationIssue[];
  permissionReport?: PluginPermissionReport | undefined;
  capabilities?: PluginCapabilityReport | undefined;
}

/** Events whose entries form adjudication chains — tier declarations mean
 * something. On notification events a tier is noise that suggests the author
 * believes it affects ordering where nothing is ordered. */
const ADJUDICATION_EVENTS = new Set(["PermissionCheck", "SystemPromptSection", "UserPromptSubmit"]);

const HANDLER_KEYS = ["command", "http", "mcpTool", "prompt", "agent"] as const;

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** The matcher is regex-matched against tool names for tool events (with a
 * silent exact-match fallback when it does not compile) and supports the
 * `/pattern/` form for discriminator events. Both silent fallbacks turn an
 * authoring mistake into behavior the author did not ask for, so an invalid
 * regex is an error here even though the runtime shrugs it off. */
function matcherRegexCompiles(matcher: string): boolean {
  if (matcher === "*" || matcher === "") return true;
  const body = matcher.startsWith("/") && matcher.endsWith("/") && matcher.length > 1 ? matcher.slice(1, -1) : matcher;
  try {
    new RegExp(body);
    return true;
  } catch {
    return false;
  }
}

function validateHooks(manifest: PluginManifest, issues: PluginValidationIssue[]): void {
  if (!manifest.hooks) return;
  for (const [event, entries] of Object.entries(manifest.hooks)) {
    if (event === "failPolicy" || !Array.isArray(entries)) continue;
    entries.forEach((entry, i) => {
      const where = `hooks.${event}[${i}]`;
      if (!matcherRegexCompiles(entry.matcher)) {
        issues.push({
          severity: "error",
          code: "hook-matcher-regex",
          message:
            `matcher ${JSON.stringify(entry.matcher)} does not compile as a regex; ` +
            `at runtime it silently degrades (exact-match fallback or never-fires) instead of matching what you wrote`,
          where,
        });
      }
      const handlers = HANDLER_KEYS.filter((k) => typeof entry[k] === "string" && entry[k]);
      if (handlers.length > 1) {
        issues.push({
          severity: "warning",
          code: "hook-multiple-handlers",
          message: `entry declares ${handlers.join(" + ")} but dispatch is first-wins (command → http → mcpTool → prompt → agent) — the rest never execute`,
          where,
        });
      }
      if (entry.tier !== undefined && !ADJUDICATION_EVENTS.has(event)) {
        issues.push({
          severity: "warning",
          code: "hook-tier-on-notification-event",
          message:
            `tier is meaningless on ${event}: tiers order adjudication chains ` +
            `(PermissionCheck / SystemPromptSection / UserPromptSubmit); notification hooks observe in config order`,
          where,
        });
      }
    });
  }
}

function validatePromptSections(manifest: PluginManifest, dir: string, issues: PluginValidationIssue[]): Promise<void> {
  const sections = manifest.contributes?.promptSections;
  if (!sections?.length) return Promise.resolve();
  const seen = new Map<string, number>();
  const checks: Promise<void>[] = [];
  sections.forEach((s, i) => {
    const where = `contributes.promptSections[${i}]`;
    const first = seen.get(s.name);
    if (first !== undefined) {
      issues.push({
        severity: "error",
        code: "prompt-section-duplicate-name",
        message:
          `section name ${JSON.stringify(s.name)} is declared twice (entries ${first} and ${i}); ` +
          `assembly is last-wins — the earlier section silently disappears`,
        where,
      });
    } else {
      seen.set(s.name, i);
    }
    if (s.dynamicModule) {
      const modulePath = resolvePluginRelativePath(dir, s.dynamicModule);
      if (!modulePath) {
        issues.push({
          severity: "error",
          code: "prompt-section-module-escape",
          message: `dynamicModule ${JSON.stringify(s.dynamicModule)} must stay inside the plugin directory`,
          where,
        });
        return;
      }
      checks.push(
        fileExists(modulePath).then((ok) => {
          if (!ok) {
            issues.push({
              severity: "error",
              code: "prompt-section-module-missing",
              message: `dynamicModule ${JSON.stringify(s.dynamicModule)} does not exist in the plugin directory`,
              where,
            });
          } else if (!isPluginRealPathInside(dir, modulePath)) {
            issues.push({
              severity: "error",
              code: "prompt-section-module-escape",
              message: `dynamicModule ${JSON.stringify(s.dynamicModule)} resolves outside the plugin directory`,
              where,
            });
          }
        }),
      );
    }
  });
  return Promise.all(checks).then(() => undefined);
}

async function validateModulePaths(manifest: PluginManifest, dir: string, issues: PluginValidationIssue[]): Promise<void> {
  const runtimeMod = (() => {
    const r = manifest.runtime;
    if (!r) return undefined;
    return typeof r === "string" ? r : r.module;
  })();
  const checks: Promise<void>[] = [];
  if (runtimeMod) {
    const modulePath = resolvePluginRelativePath(dir, runtimeMod);
    if (!modulePath) {
      issues.push({
        severity: "error",
        code: "runtime-module-escape",
        message: `runtime module ${JSON.stringify(runtimeMod)} must stay inside the plugin directory`,
        where: "runtime",
      });
    } else {
      checks.push(
        fileExists(modulePath).then((ok) => {
          if (!ok) {
            issues.push({
              severity: "error",
              code: "runtime-module-missing",
              message: `runtime module ${JSON.stringify(runtimeMod)} does not exist in the plugin directory`,
              where: "runtime",
            });
          } else if (!isPluginRealPathInside(dir, modulePath)) {
            issues.push({
              severity: "error",
              code: "runtime-module-escape",
              message: `runtime module ${JSON.stringify(runtimeMod)} resolves outside the plugin directory`,
              where: "runtime",
            });
          }
        }),
      );
    }
  }
  for (const toolMod of manifest.contributes?.tools ?? []) {
    const modulePath = resolvePluginRelativePath(dir, toolMod);
    if (!modulePath) {
      issues.push({
        severity: "error",
        code: "tool-module-escape",
        message: `contributed tool module ${JSON.stringify(toolMod)} must stay inside the plugin directory`,
        where: "contributes.tools",
      });
      continue;
    }
    checks.push(
      fileExists(modulePath).then((ok) => {
        if (!ok) {
          issues.push({
            severity: "error",
            code: "tool-module-missing",
            message: `contributed tool module ${JSON.stringify(toolMod)} does not exist in the plugin directory`,
            where: "contributes.tools",
          });
        } else if (!isPluginRealPathInside(dir, modulePath)) {
          issues.push({
            severity: "error",
            code: "tool-module-escape",
            message: `contributed tool module ${JSON.stringify(toolMod)} resolves outside the plugin directory`,
            where: "contributes.tools",
          });
        }
      }),
    );
  }
  await Promise.all(checks);
}

/** Validate the plugin rooted at `dir` (the directory containing plugin.json).
 * Never executes plugin code. */
export async function validatePlugin(dir: string): Promise<PluginValidationReport> {
  const issues: PluginValidationIssue[] = [];
  const report: PluginValidationReport = { path: dir, ok: false, issues };

  let text: string;
  try {
    text = await readFile(join(dir, "plugin.json"), "utf-8");
  } catch {
    issues.push({
      severity: "error",
      code: "manifest-missing",
      message: `no readable plugin.json in ${dir}`,
    });
    return report;
  }

  const parsed = parsePluginManifest(text);
  if (!parsed.ok) {
    issues.push({
      severity: "error",
      code: "manifest-schema",
      message: parsed.reason,
      where: "plugin.json",
    });
    return report;
  }
  const manifest = parsed.manifest;
  report.pluginName = manifest.name;

  validateHooks(manifest, issues);
  await validatePromptSections(manifest, dir, issues);
  await validateModulePaths(manifest, dir, issues);

  const permReport = pluginPermissionReport({ manifest, path: dir } as never);
  report.permissionReport = permReport;
  for (const violation of permReport.violations) {
    issues.push({
      severity: "warning",
      code: "permission-undeclared-capability",
      message: `manifest ships ${violation} capability but does not declare it in permissions — with permission enforcement the contribution is refused at load`,
      where: "permissions",
    });
  }

  report.capabilities = await describePluginCapabilities(manifest, dir);
  report.ok = !issues.some((i) => i.severity === "error");
  return report;
}

/** Human-readable rendering of a report; the JSON form is the report itself. */
/** Opt-in execution probe behind `validate --load`: spawn the real isolated
 * worker and construct the runtime exactly the way a session would, proving
 * the module parses, its default export shape is right, and create() returns.
 * This DOES execute plugin code — inside the same worker isolation the
 * production loader uses, never in the validation process — which is why it
 * is a flag and not the default. A plugin with no runtime declaration has
 * nothing to load; the probe reports it as a pass with zero work done. */
export async function validatePluginLoad(dir: string, manifest: PluginManifest, timeoutMs = 10_000): Promise<PluginValidationIssue[]> {
  const r = manifest.runtime;
  if (!r) return [];
  const runtimeMod = typeof r === "string" ? r : r.module;
  const modulePath = resolvePluginRelativePath(dir, runtimeMod);
  if (!modulePath || !(await fileExists(modulePath))) return []; // already an error in the static scan
  if (!isPluginRealPathInside(dir, modulePath)) return [];
  const toolModulePaths: string[] = [];
  for (const tool of manifest.contributes?.tools ?? []) {
    const toolPath = resolvePluginRelativePath(dir, tool);
    if (!toolPath || !(await fileExists(toolPath)) || !isPluginRealPathInside(dir, toolPath)) return [];
    toolModulePaths.push(toolPath);
  }
  const issues: PluginValidationIssue[] = [];
  // Dynamic import: the isolated runtime pulls worker machinery that the
  // static-only scan never needs — keeping it out of the static import graph
  // also keeps `plugin validate` startup lean for the common case.
  const { IsolatedPluginRuntime } = await import("./isolatedRuntime.js");
  let runtime: { dispose(): void; ready?: Promise<void> | undefined } | undefined;
  try {
    const rt = new IsolatedPluginRuntime(
      manifest.name,
      modulePath,
      {
        runDefault: async () => ({ events: [], stopReason: "end_turn" }),
        runTool: async () => ({ content: "", isError: false }),
        registerTool: () => {},
      },
      toolModulePaths,
      {},
      { cwd: dir, pluginRoot: dir, permissions: manifest.permissions },
    ) as unknown as { dispose(): void; ready: Promise<void> };
    runtime = rt;
    await Promise.race([rt.ready, new Promise((_, reject) => setTimeout(() => reject(new Error(`worker load timed out after ${timeoutMs}ms`)), timeoutMs))]);
  } catch (err) {
    issues.push({
      severity: "error",
      code: "runtime-load-failed",
      message: `runtime module failed to load in an isolated worker: ${err instanceof Error ? err.message : String(err)}`,
      where: "runtime",
    });
  } finally {
    try {
      runtime?.dispose();
    } catch {
      /* disposal of a half-loaded worker is best-effort */
    }
  }
  return issues;
}

export function formatValidationReport(report: PluginValidationReport): string {
  const lines: string[] = [];
  const name = report.pluginName ?? "(unparseable manifest)";
  const errors = report.issues.filter((i) => i.severity === "error");
  const warnings = report.issues.filter((i) => i.severity === "warning");
  lines.push(
    `${report.ok ? "PASS" : "FAIL"} ${name} — ${errors.length} error${errors.length === 1 ? "" : "s"}, ` +
      `${warnings.length} warning${warnings.length === 1 ? "" : "s"}`,
  );
  for (const issue of report.issues) {
    const tag = issue.severity === "error" ? "error" : "warn ";
    lines.push(`  ${tag} [${issue.code}] ${issue.where ? `${issue.where}: ` : ""}${issue.message}`);
  }
  if (report.capabilities) {
    lines.push(`  capabilities: ${report.capabilities.summary}`);
  }
  return lines.join("\n");
}

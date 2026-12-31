// Assembly-time evaluation of plugin-contributed prompt sections. Static
// sections pass through verbatim; dynamicModule sections import their module
// and invoke the render export with a bounded wall-clock budget — a hanging
// or crashing module must never break prompt assembly, so failure degrades
// to omitting the section with a warning.

import { statSync } from "node:fs";
import { importFileUrl } from "./esmFileUrl.js";
import { isPluginRealPathInside, resolvePluginRelativePath } from "./pluginPath.js";

/** Wall-clock budget for one dynamic section evaluation. Prompt assembly is
 * rare per session but still latency-sensitive; a module that cannot produce
 * its text inside this window is omitted rather than waited on. */
export const PROMPT_SECTION_EVAL_BUDGET_MS = 200;

export interface PromptSectionContribution {
  name: string;
  order: number;
  text?: string | undefined;
  dynamicModule?: string | undefined;
  requires?: string[] | undefined;
  provenance?: { kind: string; name?: string | undefined; path?: string | undefined } | undefined;
}

export interface EvaluatedPromptSection {
  name: string;
  order: number;
  source: "plugin";
  requires?: string[] | undefined;
  text: string;
}

/** Pick the render function out of a section module's exports: the default
 * export or a named `render`/`section` export, mirroring the tool-module
 * export-picking convention. */
function pickRenderExport(mod: Record<string, unknown>): ((ctx: unknown) => unknown) | null {
  for (const candidate of [mod.default, mod.render, mod.section]) {
    if (typeof candidate === "function") return candidate as (ctx: unknown) => unknown;
  }
  return null;
}

/** Evaluate one dynamic section module. Returns the produced text or null
 * when the module is unusable — callers omit the section. The module URL is
 * cache-busted by content mtime so an edited module re-imports on the next
 * assembly instead of serving the stale first import for the process's life. */
async function evaluateDynamicModule(modulePath: string, ctx: { cwd: string; toolNames: string[] }): Promise<string | null> {
  let version = "0";
  try {
    const st = statSync(modulePath);
    version = `${Math.floor(st.mtimeMs)}-${st.size}`;
  } catch {
    return null;
  }
  const url = `${importFileUrl(modulePath)}?v=${version}`;
  const mod = (await import(url)) as Record<string, unknown>;
  const render = pickRenderExport(mod);
  if (!render) return null;
  // The budget bounds the render invocation, not the module import: a cold
  // first import of a fresh module can outlast the budget on a loaded runner
  // and must not drop a section whose render itself is instant.
  const out = await Promise.race([
    Promise.resolve().then(() => render({ cwd: ctx.cwd, toolNames: ctx.toolNames })),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), PROMPT_SECTION_EVAL_BUDGET_MS)),
  ]);
  return typeof out === "string" && out.length > 0 ? out : null;
}

/** Resolve plugin prompt-section contributions into assembly-ready sections.
 * Dynamic evaluation is fail-soft per section: timeout, crash, missing
 * exports, or non-string output all omit just that section, with the warning
 * carrying the contributing plugin's name for attribution. */
export async function evaluatePluginPromptSections(
  contributions: readonly PromptSectionContribution[],
  ctx: { cwd: string; toolNames: string[] },
  onWarn: (message: string) => void = (m) => console.warn(m),
): Promise<EvaluatedPromptSection[]> {
  const out: EvaluatedPromptSection[] = [];
  for (const c of contributions) {
    const plugin = c.provenance?.name ?? "unknown";
    if (c.text !== undefined) {
      if (c.text.length > 0) {
        out.push({
          name: c.name,
          order: c.order,
          source: "plugin",
          ...(c.requires !== undefined ? { requires: c.requires } : {}),
          text: c.text,
        });
      }
      continue;
    }
    if (c.dynamicModule === undefined) continue;
    const pluginPath = c.provenance?.path;
    if (!pluginPath) {
      onWarn(`[promptSections] section "${c.name}" from plugin "${plugin}" has no plugin path — skipped`);
      continue;
    }
    const modulePath = resolvePluginRelativePath(pluginPath, c.dynamicModule);
    if (!modulePath) {
      onWarn(`[promptSections] dynamic section "${c.name}" from plugin "${plugin}" has a dynamicModule path outside its plugin directory — section omitted`);
      continue;
    }
    try {
      if (!isPluginRealPathInside(pluginPath, modulePath)) {
        onWarn(`[promptSections] dynamic section "${c.name}" from plugin "${plugin}" resolves outside its plugin directory — section omitted`);
        continue;
      }
      const text = await evaluateDynamicModule(modulePath, ctx);
      if (text === null) {
        onWarn(`[promptSections] dynamic section "${c.name}" from plugin "${plugin}" produced nothing (timeout, error, or no render export) — section omitted`);
        continue;
      }
      out.push({
        name: c.name,
        order: c.order,
        source: "plugin",
        ...(c.requires !== undefined ? { requires: c.requires } : {}),
        text,
      });
    } catch (err) {
      onWarn(
        `[promptSections] dynamic section "${c.name}" from plugin "${plugin}" failed — ` +
          `${err instanceof Error ? err.message : String(err)}; section omitted`,
      );
    }
  }
  return out;
}

// Plugin runtime toolkit: context transform, event sink, and contributed tools.

import type { PluginToolDef } from "@codepilot/kernel/runtimeContract.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";
import { BoundedSinkQueue, type SessionEventSink } from "@codepilot/session-store/sink.js";
import { jsonSchemaToZod } from "@codepilot/mcp/jsonSchema.js";
import { validatePluginToolDef } from "./toolDefValidation.js";

/** Wall-clock ceiling for a single plugin tool invocation (bash-aligned). */
const PLUGIN_TOOL_TIMEOUT_MS = 60_000;

export type PluginHost = {
  pluginState: {
    setContextTransform(transform: ((view: ProviderMessage[]) => ProviderMessage[]) | undefined): void;
  };
  eventSink: BoundedSinkQueue | undefined;
  setEventSink(value: BoundedSinkQueue | undefined): void;
  toolRegistry: ToolRegistry;
};

/**
 * Install a plugin-provided context transform. The ABI type
 * `PluginContextTransform` is the structural twin of a transform over
 * `ProviderMessage[]`, so this stores it directly; `agent.ts` applies it on
 * a copy of the view, validates the result, and falls back to the
 * untransformed view on any problem (fail-soft). Setting it again replaces
 * the previous transform.
 */
export function setPluginContextTransform(host: PluginHost, transform: (view: ProviderMessage[]) => ProviderMessage[]): void {
  host.pluginState.setContextTransform(transform);
}

/**
 * Register a plugin-provided additive event sink. The sink is wrapped in a
 * {@link BoundedSinkQueue} so it mirrors JSONL lines on a background drain
 * and can never block or fail the canonical append (fail-soft enforced by
 * the host). Registering again closes the previous sink and installs the
 * new one. The ABI `PluginEventSink` is the structural twin of
 * `SessionEventSink`, so it is stored directly.
 */
export function registerPluginEventSink(host: PluginHost, sink: SessionEventSink): void {
  const prev = host.eventSink;
  host.setEventSink(
    new BoundedSinkQueue(sink, {
      onError: (err) => process.stderr.write(`[session] event sink error: ${err.message}\n`),
    }),
  );
  if (prev) void prev.close();
}

/**
 * Adapt a plugin-contributed {@link PluginToolDef} into a real registry
 * entry the model can call. The JSON-schema input is converted to Zod with
 * the same helper MCP tools use (`jsonSchemaToZod`), so it type-checks and
 * flows through the normal validation + PreToolUse/PostToolUse + permission
 * pipeline. A plugin tool may NOT overwrite a built-in (or earlier plugin)
 * tool of the same name — the first registration wins and later ones are
 * rejected with a warning, so a plugin cannot silently hijack `bash`/`read_file`.
 */
export function registerPluginTool(
  host: PluginHost,
  def: PluginToolDef,
  opts: { pluginName?: string | undefined } = {},
): import("@codepilot/contracts/registration.js").RegistrationHandle | null {
  // Deep validation: wire-incompatible definitions fail fast here with
  // plugin attribution instead of deep inside a provider request. Errors
  // refuse registration; warnings surface but do not block.
  const problems = validatePluginToolDef(def, opts.pluginName);
  for (const prob of problems) {
    process.stderr.write(`[session] plugin tool ${prob.severity}: ${prob.message}\n`);
  }
  if (problems.some((prob) => prob.severity === "error")) {
    const nameHint = typeof def?.name === "string" && def.name.trim() ? ` "${def.name.trim()}"` : "";
    process.stderr.write(`[session] plugin tool${nameHint} ignored — invalid definition (see errors above)\n`);
    return null;
  }
  const name = typeof def?.name === "string" ? def.name.trim() : "";
  if (!name) throw new Error("plugin tool is missing a name");
  if (host.toolRegistry.get(name)) {
    process.stderr.write(`[session] plugin tool "${name}" ignored — a tool with that name already exists\n`);
    return null;
  }
  const schema = def.parameters && typeof def.parameters === "object" ? def.parameters : { type: "object", properties: {} };
  return host.toolRegistry.register({
    name,
    description: typeof def.description === "string" ? def.description : "",
    inputSchema: jsonSchemaToZod(schema as Record<string, unknown>),
    permission: def.permission ?? "execute",
    // Host-assigned trust posture: plugin schemas never self-authorize direct
    // wire exposure, and omitted target metadata is opaque content rather than
    // a claimed filesystem domain.
    exposure: "deferred",
    permissionDomain: def.permissionDomain ?? { kind: "content" },
    source: "plugin",
    ...(opts.pluginName ? { pluginMeta: { pluginName: opts.pluginName } } : {}),
    execute: async (input, ctx) => {
      // Run the plugin's handler with an ABI-safe context subset. Any throw
      // or wall-clock timeout becomes an error tool_result, never a crash.
      const timeoutMs = PLUGIN_TOOL_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`plugin tool "${name}" timed out after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      });
      try {
        const r = await Promise.race([
          def.execute(input, {
            cwd: ctx.cwd,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          }),
          timeoutPromise,
        ]);
        return {
          content: typeof r?.content === "string" ? r.content : String(r?.content ?? ""),
          isError: r?.isError === true,
        };
      } catch (err) {
        return {
          content: `plugin tool "${name}" failed: ${(err as Error).message}`,
          isError: true,
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  });
}

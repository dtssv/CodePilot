// Live-session plugin runtime rebinding: invalidates the session's cached
// runtime instance so the next prompt re-resolves through the same create()
// wiring with the new factory, tools, transform or sink. Reload refuses busy
// sessions, so the cached instance is always idle here.

import type { AgentRuntime } from "@codepilot/kernel/runtimeContract.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";
import type { BoundedSinkQueue } from "@codepilot/session-store/sink.js";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";

interface RuntimeRebindHost {
  runtimeName: string | undefined;
  setRuntimeName(value: string | undefined): void;
  runtime: AgentRuntime | null;
  setRuntime(value: AgentRuntime | null): void;
  pluginRuntimeOwners?: Readonly<Record<string, string>> | undefined;
  /** Live era's registration set — revoked here so a stashed toolkit firing
   * after teardown is refused instead of leaking orphan tools. */
  pluginToolRegistrations?: import("@codepilot/contracts/registration.js").RegistrationSet | undefined;
  toolRegistry: ToolRegistry;
  pluginState: {
    setContextTransform(transform: ((view: ProviderMessage[]) => ProviderMessage[]) | undefined): void;
  };
  eventSink: BoundedSinkQueue | undefined;
  setEventSink(value: BoundedSinkQueue | undefined): void;
}

interface RuntimeRebindReport {
  /** Cache invalidated — the next prompt re-resolves and rewires the surface. */
  rebound: boolean;
  /** Owning plugin vanished — the session falls back to the default loop. */
  degraded: boolean;
  /** Human-readable one-liner for the reload report; empty when a no-op. */
  note: string;
}

/**
 * Remove every contribution the runtime's create() wired into the session:
 * plugin-sourced tools leave the registry (unregister also invalidates the
 * provider-schema memo), the context transform clears, and the event sink
 * closes. Only the session's own runtime resolution can have installed any
 * of these, so they all belong to the instance being torn down.
 */
export function unwirePluginSurface(host: RuntimeRebindHost): void {
  // The outgoing runtime instance is never reused once unwired: release its
  // workers/timers/listeners before dropping the reference, best-effort.
  const outgoing = host.runtime as { dispose?: (() => void | Promise<void>) | undefined } | undefined;
  if (outgoing && typeof outgoing.dispose === "function") {
    try {
      void Promise.resolve(outgoing.dispose()).catch(() => {});
    } catch {
      /* sync throw inside dispose() — same isolation */
    }
  }
  // Era-scoped teardown first: revoke the resolution's registration set,
  // which disposes exactly the handles this era admitted — including any
  // late asynchronous registrations — and refuses anything the stashed
  // toolkit fires afterwards. The scan below stays as defense-in-depth for
  // registrations that bypassed the era toolkit entirely.
  if (host.pluginToolRegistrations && !host.pluginToolRegistrations.revoked) {
    try {
      void Promise.resolve(host.pluginToolRegistrations.revokeAndDispose()).catch(() => {});
    } catch {
      /* revocation must never abort the unwire */
    }
  }
  for (const name of host.toolRegistry.names()) {
    const tool = host.toolRegistry.get(name);
    if (tool?.source === "plugin") host.toolRegistry.unregister(name);
  }
  host.pluginState.setContextTransform(undefined);
  const sink = host.eventSink;
  host.setEventSink(undefined);
  if (sink) {
    // Teardown is best-effort: a plugin sink whose close throws or rejects
    // must not abort the rebind halfway and must not surface as an
    // unhandled rejection — the surface is already unwired either way.
    try {
      void Promise.resolve(sink.close()).catch(() => {});
    } catch {
      /* sync throw inside close() — same isolation */
    }
  }
}

/**
 * Re-evaluate the session's plugin runtime against freshly reloaded plugin
 * state. Semantics:
 *
 * - Owning plugin reloaded cleanly → invalidate the cached instance; the next
 *   prompt re-resolves through the (possibly replaced) factory and rewires
 *   tools / transform / sink from scratch.
 * - Owning plugin failed to load or lost trust → the in-memory instance is
 *   what was consented when it loaded, so it keeps running untouched; a
 *   broken edit never takes a working session down with it.
 * - Owning plugin removed from disk → the user withdrew it deliberately:
 *   unwire the surface and fall back to the default loop.
 * - An explicit `runtime` edit in the file-backed config adopts the new name
 *   (mirroring how every other config edit applies on reload). Plugin-DEFAULT
 *   runtimes never adopt mid-session — engine choice beyond refresh stays a
 *   construction-time concern.
 */
export function rebindPluginRuntime(
  host: RuntimeRebindHost,
  opts: {
    /** Plugins discovered in the fresh pass, by name. */
    present: ReadonlySet<string>;
    /** Load/trust errors from the fresh pass, by plugin name. */
    errors: ReadonlyMap<string, string>;
    /** The fresh file-backed config's explicit runtime, when set. */
    configuredRuntime: string | undefined;
  },
): RuntimeRebindReport {
  const noop: RuntimeRebindReport = {
    rebound: false,
    degraded: false,
    note: "",
  };
  const current = host.runtimeName;

  // An explicit config edit outranks everything: it is the user's own
  // statement of which engine the session runs on.
  if (opts.configuredRuntime !== undefined && opts.configuredRuntime !== current) {
    unwirePluginSurface(host);
    host.setRuntime(null);
    host.setRuntimeName(opts.configuredRuntime);
    return {
      rebound: true,
      degraded: false,
      note: `runtime switched to "${opts.configuredRuntime}"`,
    };
  }

  if (!current || current === "default") return noop;
  const owner = host.pluginRuntimeOwners?.[current];
  if (!owner) return noop; // not plugin-owned — nothing rebinds

  if (!opts.present.has(owner)) {
    unwirePluginSurface(host);
    host.setRuntime(null);
    host.setRuntimeName(undefined);
    return {
      rebound: false,
      degraded: true,
      note: `plugin "${owner}" removed — fell back to the default runtime`,
    };
  }
  if (opts.errors.has(owner)) {
    return {
      ...noop,
      note: `plugin "${owner}" failed to reload (${opts.errors.get(owner)}) — keeping the in-memory runtime`,
    };
  }

  unwirePluginSurface(host);
  host.setRuntime(null);
  return {
    rebound: true,
    degraded: false,
    note: `runtime "${current}" rebound`,
  };
}

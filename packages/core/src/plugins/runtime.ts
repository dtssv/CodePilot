import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { collectToolDefs } from "@codepilot/plugins/declarativeTools.js";
import { pathToFileURL } from "node:url";
import type { RuntimeFactory } from "@codepilot/agentkernel/runtimeContract.js";
import type { PluginRuntimeRegistry } from "@codepilot/plugins/types.js";
import { IsolatedPluginRuntime, isolatedRuntimeAvailable } from "@codepilot/plugins/isolatedRuntime.js";
import { PluginTrustStore } from "@codepilot/plugins/plugins-trust.js";
import { pluginSensitiveTrusted } from "@codepilot/plugins/capabilities.js";
import { discoverPlugins, pluginDefaultRuntime } from "./discover.js";
import { allowsCapability, untrustedPluginMessage } from "@codepilot/plugins/gating.js";
import type {
  InitPluginRuntimesOptions,
  Plugin,
  PluginRuntimeInit,
  PluginRuntimeLoadResult,
  PluginTrustGate,
} from "@codepilot/plugins/types.js";

/**
 * Runtime-name ownership by registry. Runtime factories themselves carry no
 * trustworthy provenance (a plugin controls the factory object and its name),
 * so ownership is recorded at the trusted discovery/registration boundary.
 * Re-registration by the same plugin is idempotent; a different plugin — or a
 * plugin trying to shadow a non-plugin/builtin runtime — is rejected.
 */
const runtimeRegistrationOwners = new WeakMap<PluginRuntimeRegistry, Map<string, string>>();

/**
 * Content fingerprint of the whole plugin tree (relative paths + file bytes,
 * sorted for determinism). This is a cache-addressing key, not a security
 * fingerprint — the consent hash in plugins-trust stays the trust instrument.
 * Trees are walked shallowly-bounded: beyond 512 entries the walk stops and
 * the truncation fact itself is folded in, so giant resource dirs cannot
 * stall a reload (runtime modules are small by nature).
 */
function pluginTreeHash(pluginPath: string): string {
  const hash = createHash("sha256");
  const entries: string[] = [];
  const walk = (dir: string): void => {
    if (entries.length >= 512) return;
    for (const name of readdirSync(dir)) {
      if (entries.length >= 512) break;
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) entries.push(relative(pluginPath, full));
    }
  };
  try {
    walk(pluginPath);
  } catch {
    /* unreadable entries hash as their absence — addressing only */
  }
  entries.sort();
  for (const rel of entries) {
    hash.update(rel);
    hash.update("\0");
    try {
      hash.update(readFileSync(join(pluginPath, rel)));
    } catch {
      hash.update("unreadable");
    }
    hash.update("\0");
  }
  if (entries.length >= 512) hash.update("truncated-at-512");
  return hash.digest("hex").slice(0, 24);
}

/**
 * Stage the plugin tree into a content-addressed cache directory and return
 * the staged root. Importing the runtime module from there makes module
 * freshness a property of the PATH — every module loader keys its cache on
 * the path, so unchanged content reuses the cached module and edited content
 * arrives under a fresh path with zero loader-specific cache-busting tricks.
 * Staging the whole tree (not just the entry) keeps relative imports inside
 * multi-file runtimes consistent within one content version. The copy is
 * atomic per content version: siblings race-safe by rename, and a loser of
 * the race simply uses the winner's identical bytes. Staged copies live in
 * the OS temp dir, which the operating system reclaims.
 */
function stagePluginTree(p: Plugin): string {
  const hash = pluginTreeHash(p.path);
  const safeName = p.manifest.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const cacheRoot = join(tmpdir(), "codepilot-plugin-runtimes");
  const dest = join(cacheRoot, `${safeName}-${hash}`);
  if (existsSync(dest)) return dest;
  const staging = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    cpSync(p.path, staging, { recursive: true });
    renameSync(staging, dest);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    // A concurrent stager won the race with identical content — use it.
    if (!existsSync(dest)) throw err;
  }
  return dest;
}

/**
 * Import each discovered plugin's `runtime` module and register its
 * `RuntimeFactory` (default or `factory`/`runtimeFactory` export). Per-plugin
 * isolated; failures collected in `errors`. Call after `discoverPlugins`.
 */
export async function loadPluginRuntimes(
  plugins: Map<string, Plugin>,
  registry: PluginRuntimeRegistry,
  trust?: PluginTrustGate,
  strictPermissions = false,
): Promise<PluginRuntimeLoadResult> {
  const registered = new Map<string, string>();
  const errors = new Map<string, string>();

  for (const p of plugins.values()) {
    const rt = p.manifest.runtime;
    if (!rt) continue;
    if (!pluginSensitiveTrusted(p, trust)) {
      errors.set(p.manifest.name, untrustedPluginMessage(p, trust));
      continue;
    }
    if (!allowsCapability(p.manifest, "runtime", strictPermissions)) {
      // Opted into enforcement but didn't declare "runtime": do NOT import
      // the module (importing is itself code execution). Record it so hosts
      // can surface the refusal via /plugins.
      errors.set(
        p.manifest.name,
        `runtime module not loaded: plugin did not declare the "runtime" permission`,
      );
      continue;
    }
    const relModule = typeof rt === "string" ? rt : rt.module;
    const nameOverride = typeof rt === "object" ? rt.name : undefined;
    try {
      const modulePath = join(p.path, relModule);
      if (!existsSync(modulePath)) {
        throw new Error(`runtime module not found: ${modulePath}`);
      }
      const staged = stagePluginTree(p);
      // Isolation is the default posture: plugin code never executes in the
      // host process unless the manifest explicitly opts out. Compat evidence:
      // every reference runtime shape (delegation / sink / tool contribution)
      // passes through the bridge (isolatedCompat.test.ts). An explicit
      // `isolated:true` is a hard requirement — it errors rather than fall
      // back; the default degrades to in-process with a warning where no
      // worker runtime exists (compiled single-file binaries, for now).
      // Isolation is decided BEFORE any import: importing is itself code
      // execution, so a path that imports in-process first would void it.
      // Isolation requires the name contract: the factory's declared name is
      // unknowable without executing the module, so only manifests declaring
      // runtime.name are isolatable. Nameless manifests degrade in-process
      // with a nudge — backward compatibility is exact, isolation is the
      // reward for declaring. `isolated:false` opts out silently;
      // `isolated:true` is a hard contract and errors when unfulfillable.
      // Opt-in: session-integration evidence (pluginRuntimeSession) shows the
      // delegation path under default isolation still drops plugin effects in
      // real sessions — see §10.4z16. The flip stays blocked until those
      // integration failures close; bridge coverage alone is not sufficient.
      const isolatedWanted = typeof rt === "object" && rt.isolated === true;
      const nameDeclared = typeof rt === "object" && typeof rt.name === "string" && rt.name.length > 0;
      let isolated = false;
      if (isolatedWanted) {
        if (!isolatedRuntimeAvailable()) {
          throw new Error(
            "runtime isolation explicitly required but no worker runtime is available in this build",
          );
        } else if (!nameDeclared) {
          throw new Error(
            "isolated runtime must declare runtime.name in the manifest (the factory name cannot be discovered without executing the module)",
          );
        } else {
          isolated = true;
        }
      }

      let factory: RuntimeFactory | undefined;
      let factoryName: string | undefined;
      if (isolated) {
        factoryName = nameOverride;
      } else {
        const moduleUrl = pathToFileURL(join(staged, relModule)).href;
        const mod = (await import(moduleUrl)) as Record<string, unknown>;
        factory = (mod.default ?? mod.factory ?? mod.runtimeFactory) as RuntimeFactory | undefined;
        if (!factory || typeof factory !== "object") {
          throw new Error(
            `plugin runtime module must export a RuntimeFactory (default, "factory", or "runtimeFactory" export)`
          );
        }
        factoryName = nameOverride ?? factory.name;
        if (typeof factory.create !== "function") {
          throw new Error("runtime factory has no create(deps) function");
        }
      }
      if (!factoryName || typeof factoryName !== "string") {
        throw new Error("runtime factory has no name (set manifest runtime.name or factory.name)");
      }
      let owners = runtimeRegistrationOwners.get(registry);
      if (!owners) {
        owners = new Map();
        runtimeRegistrationOwners.set(registry, owners);
      }
      let existingOwner = owners.get(factoryName);
      // `RuntimeRegistry.unregister` is outside this module's control; a
      // registration removed that way must not leave a permanent ownership
      // tombstone. Occupancy is the live registration plus this provenance map.
      if (existingOwner && !registry.has(factoryName)) {
        owners.delete(factoryName);
        existingOwner = undefined;
      }
      if (factoryName === "default") {
        throw new Error(`runtime name "default" is reserved for the built-in agent loop`);
      }
      if (existingOwner && existingOwner !== p.manifest.name) {
        throw new Error(
          `runtime name "${factoryName}" is already registered by plugin "${existingOwner}"`,
        );
      }
      if (!existingOwner && registry.has(factoryName)) {
        throw new Error(
          `runtime name "${factoryName}" would shadow an existing non-plugin runtime`,
        );
      }
      if (isolated) {
        const stagedModule = join(staged, relModule);
        const fname = factoryName;
        const declaredToolsIso = allowsCapability(p.manifest, "tools", strictPermissions);
        const pluginLabelIso = p.manifest.name;
        // Declarative tool contribution: module paths resolve against the
        // staged tree exactly like the runtime module itself. The capability
        // gate is identical to programmatic registerTool — an undeclared
        // `tools` permission voids the channel before any import happens.
        const contributesIso = (p.manifest as { contributes?: { tools?: string[] } }).contributes?.tools ?? [];
        if (contributesIso.length > 0 && !declaredToolsIso) {
          throw new Error(
            `plugin "${pluginLabelIso}" declares contributes.tools without the "tools" permission in its manifest — refused (capability enforcement)`,
          );
        }
        const stagedToolPaths = contributesIso.map((t) => join(staged, t));
        registry.register({
          name: fname,
          create: (deps) => {
            const rt0 = new IsolatedPluginRuntime(fname, stagedModule, {
              runDefault: (input, d) => deps.toolkit.runDefault(input as never, d as never),
              runTool: (call, d, _mode) =>
                deps.toolkit.runTool(call as never, d as never, async () => {}, "agent") as never,
              registerTool: (def, execute) => {
                // Same capability enforcement as the in-process path — worker
                // isolation must not become a bypass for undeclared tools.
                if (!declaredToolsIso) {
                  throw new Error(
                    `plugin "${pluginLabelIso}" registered a tool without declaring the "tools" permission in its manifest — refused (capability enforcement)`,
                  );
                }
                return deps.toolkit.registerTool({ ...def, execute } as never);
              },
              setContextTransform: (t) => deps.toolkit.setContextTransform(t as never),
              registerEventSink: (s) => deps.toolkit.registerEventSink(s as never),
            }, stagedToolPaths) as never;
            return rt0;
          },
        });
      } else {
        // Same migration semantics as the runtime/hooks/mcp gates: a missing
        // permissions array is legacy-allow; a present array (even empty)
        // opts into enforcement and undeclared tools are refused.
        const declaredTools = allowsCapability(p.manifest, "tools", strictPermissions);
        const boundCreate = factory!.create.bind(factory);
        const pluginLabel = p.manifest.name;
        // Declarative tool contribution (in-process twin of the worker path):
        // modules import here, in the plugin's own execution context; a
        // declared module with no valid export fails the load with the same
        // contract error the worker raises.
        const contributesInproc = (p.manifest as { contributes?: { tools?: string[] } }).contributes?.tools ?? [];
        if (contributesInproc.length > 0 && !declaredTools) {
          throw new Error(
            `plugin "${pluginLabel}" declares contributes.tools without the "tools" permission in its manifest — refused (capability enforcement)`,
          );
        }
        const declarativeDefs: Array<Record<string, unknown>> = [];
        for (const toolRel of contributesInproc) {
          const toolUrl = pathToFileURL(join(staged, toolRel)).href;
          const toolMod = (await import(toolUrl)) as Record<string, unknown>;
          const exported = collectToolDefs(toolMod);
          if (exported.length === 0) {
            throw new Error(
              `plugin "${pluginLabel}" declared tool module ${toolRel} exports no valid tool definitions ` +
                `(expected a ToolDef-shaped export: { name, description, parameters, execute })`,
            );
          }
          declarativeDefs.push(...(exported as Array<Record<string, unknown>>));
        }
        registry.register({
          name: factoryName,
          create: (deps) => {
            const registerDeclarative = (): void => {
              for (const def of declarativeDefs) {
                deps.toolkit.registerTool(def as never);
              }
            };
            if (declaredTools) {
              const rt = boundCreate(deps);
              registerDeclarative();
              return rt;
            }
            // Capability enforcement: a plugin that never declared the
            // "tools" permission must not register tools — silently allowing
            // it would make the permission advisory-only. The toolkit is
            // wrapped so registerTool throws; the failure aborts create(),
            // surfacing as a runtime-creation error rather than a silent skip.
            const toolkit = deps.toolkit;
            if (typeof toolkit?.registerTool !== "function") return boundCreate(deps);
            // Proxy delegation preserves the toolkit's prototype methods;
            // only registerTool is intercepted.
            const wrapped = new Proxy(toolkit, {
              get(target, prop, receiver) {
                if (prop === "registerTool") {
                  return () => {
                    throw new Error(
                      `plugin "${pluginLabel}" registered a tool without declaring the "tools" permission in its manifest — refused (capability enforcement)`,
                    );
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            });
            const rt = boundCreate({ ...deps, toolkit: wrapped });
            registerDeclarative();
            return rt;
          },
        });
      }
      owners.set(factoryName, p.manifest.name);
      registered.set(p.manifest.name, factoryName);
    } catch (err) {
      errors.set(p.manifest.name, (err as Error).message);
    }
  }
  return { registered, errors };
}

/**
 * Discover plugins for `cwd`, register their runtimes, and report the session
 * default runtime if any. The one call hosts need; `createSession` does it
 * automatically. Idempotent — safe to call once per session.
 */
export async function initPluginRuntimes(
  cwd: string,
  opts: InitPluginRuntimesOptions
): Promise<PluginRuntimeInit> {
  const plugins = await discoverPlugins(cwd, opts);
  let trust = opts.trust;
  if (!trust) {
    const store = new PluginTrustStore();
    await store.load();
    trust = store;
  }
  const loaded = await loadPluginRuntimes(plugins, opts.registry, trust, opts.strictPermissions);
 // A plugin whose module failed to load must not be named as the default —
 // that would turn a load warning into a hard failure at prompt time.
  const loadable = new Map(
    [...plugins].filter(([name]) => !loaded.errors.has(name))
  );
  return {
    ...loaded,
    plugins,
    defaultRuntime: pluginDefaultRuntime(loadable, opts.existingRuntime, loaded.registered),
  };
}
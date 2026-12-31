import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pluginContentHash } from "./pluginsTrust.js";
import type {
  Plugin,
  PluginCapabilityReport,
  PluginManifest,
  PluginPermission,
  PluginPermissionReport,
  PluginRuntimeIsolation,
  PluginTrustGate,
} from "./types.js";

/** True when the manifest ships executable surfaces (hooks / MCP servers /
 * runtime code) — the content a trust decision must cover. Skills, commands
 * and provider templates are data and stay outside this gate. */
function pluginShipsSensitiveContent(m: PluginManifest): boolean {
  return (
    (!!m.hooks && Object.keys(m.hooks).length > 0) ||
    (!!m.mcpServers && Object.keys(m.mcpServers).length > 0) ||
    m.runtime !== undefined ||
    (m.contributes?.tools?.length ?? 0) > 0 ||
    (m.contributes?.promptSections?.length ?? 0) > 0
  );
}

/** Resolve a manifest runtime's execution posture. Anything other than an
 * explicit `isolated: false` stays on the default sandboxed-worker path. */
export function runtimeIsolationOf(manifest: Pick<PluginManifest, "runtime">): PluginRuntimeIsolation {
  const rt = manifest.runtime;
  if (rt === undefined) return "none";
  if (typeof rt === "object" && rt !== null && rt.isolated === false) return "in-process";
  return "isolated";
}

/** Why an in-process runtime opt-out is refused, or undefined when allowed.
 * Project plugins may never opt out of worker isolation; user plugins must
 * declare the explicit `inProcessRuntime` capability (and still pass the
 * content-trust gate at load time). */
export function inProcessRuntimeRefusal(plugin: Pick<Plugin, "manifest" | "source" | "path">): string | undefined {
  if (runtimeIsolationOf(plugin.manifest) !== "in-process") return undefined;
  const name = plugin.manifest.name;
  if (plugin.source === "project") {
    return `plugin "${name}" (${plugin.path}) requests runtime.isolated:false but project plugins must run isolated — refused`;
  }
  if (!Array.isArray(plugin.manifest.permissions) || !plugin.manifest.permissions.includes("inProcessRuntime")) {
    return (
      `plugin "${name}" requests runtime.isolated:false but does not declare the ` +
      `"inProcessRuntime" permission — in-process execution requires explicit opt-in — refused`
    );
  }
  return undefined;
}

/**
 * Whether a plugin's sensitive parts (hooks / MCP servers / runtime code) may
 * load. Any plugin shipping sensitive content needs an explicit approval whose
 * recorded hash matches the current content — for project plugins because
 * opening an untrusted repo must not run its code, and for user plugins
 * because a process running as the user could otherwise drop a directory into
 * the plugins folder and gain execution with no consent interaction. A plugin
 * with no sensitive content is data-only and loads without a record.
 */
export function pluginSensitiveTrusted(p: Plugin, trust: PluginTrustGate | undefined): boolean {
  // No gate wired → not trusted. Callers that legitimately run gate-less
  // (tests, embedders) must opt out explicitly via ALWAYS_TRUSTING_GATE so
  // "forgot to wire" and "deliberately ungated" stop sharing a shape.
  if (!trust) return false;
  const hash = pluginContentHash(p.manifest, p.path);
  if (p.source === "project" && trust.recorded) return trust.recorded(p.manifest.name) === hash;
  if (pluginShipsSensitiveContent(p.manifest) && trust.recorded) {
    return trust.recorded(p.manifest.name) === hash;
  }
  return trust.isTrusted(p.manifest.name, hash);
}

/**
 * Data-plane tamper check for skills/agents/commands directories. Data alone
 * cannot execute, so a first-seen plugin's data loads without approval — the
 * same exposure as the user writing those files themselves. But a RECORDED
 * plugin whose content no longer matches is a tampered plugin: its manifest's
 * own claim of being data-only is suspect, so the whole plugin is cut off
 * until re-confirmed. Distinct from {@link pluginSensitiveTrusted}, which
 * gates the executable surfaces and requires approval from first sight.
 */
export function pluginDataPlaneCutOff(p: Plugin, trust: PluginTrustGate | undefined): boolean {
  if (!trust?.recorded) return false;
  const rec = trust.recorded(p.manifest.name);
  if (rec === null) return false;
  return rec !== pluginContentHash(p.manifest, p.path);
}

/** Capability-bearing resources a plugin can contribute, and the permission
 * each requires. These are the ones that run code or spawn processes. */
const GATED_CAPABILITIES: ReadonlyArray<{
  cap: PluginPermission;
  present: (m: PluginManifest) => boolean;
}> = [
  {
    cap: "hooks",
    present: (m) => !!m.hooks && Object.keys(m.hooks).length > 0,
  },
  {
    cap: "mcp",
    present: (m) => !!m.mcpServers && Object.keys(m.mcpServers).length > 0,
  },
  {
    cap: "runtime",
    present: (m) => m.runtime !== undefined,
  },
  {
    cap: "inProcessRuntime",
    present: (m) => runtimeIsolationOf(m) === "in-process",
  },
  {
    cap: "tools",
    present: (m) => (m.contributes?.tools?.length ?? 0) > 0,
  },
  {
    cap: "promptSections",
    present: (m) => (m.contributes?.promptSections?.length ?? 0) > 0,
  },
];

/**
 * Report a plugin's declared permissions vs. the capabilities its manifest
 * ships. `violations` is empty when the plugin didn't opt into enforcement.
 */
export function pluginPermissionReport(plugin: Plugin): PluginPermissionReport {
  const m = plugin.manifest;
  const enforced = Array.isArray(m.permissions);
  const declared = enforced ? [...new Set(m.permissions!)] : [];
  const used = GATED_CAPABILITIES.filter((g) => g.present(m)).map((g) => g.cap);
  const violations = enforced ? used.filter((c) => !declared.includes(c)) : [];
  return { name: m.name, declared, enforced, used, violations };
}

/** Statically scan a runtime module's source for `registerTool({ name: "..." })`
 * calls and return the tool names it can find. Pure string scan — never
 * executes the module. Misses dynamically-built names (reported via
 * `toolsPartial`). */
function scanRuntimeToolNames(moduleSource: string): string[] {
  const names = new Set<string>();
  // Match `registerTool( ... name: "x" ... )` without executing anything. We
  // only look at the first `name:` after each `registerTool(` occurrence.
  const re = /registerTool\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(moduleSource))) {
    const rest = moduleSource.slice(m.index, m.index + 600);
    const nameMatch = rest.match(/\bname\s*:\s*["'`]([A-Za-z0-9_.-]+)["'`]/);
    if (nameMatch?.[1]) names.add(nameMatch[1]);
  }
  return [...names];
}

/** Resolve the runtime module path from a manifest's `runtime` field. */
function runtimeModulePath(manifest: PluginManifest): string | null {
  const r = manifest.runtime;
  if (!r) return null;
  const mod = typeof r === "string" ? r : r.module;
  return typeof mod === "string" && mod.trim() ? mod : null;
}

/**
 * Build a {@link PluginCapabilityReport} from a manifest. When `pluginDir` is
 * given, directory resources are counted and the runtime module is scanned for
 * tool names. Pure and execution-free.
 */
export async function describePluginCapabilities(manifest: PluginManifest, pluginDir?: string): Promise<PluginCapabilityReport> {
  const countDir = async (sub: string): Promise<number> => {
    if (!pluginDir) return 0;
    try {
      const entries = await readdir(join(pluginDir, sub));
      return entries.filter((e) => !e.startsWith(".")).length;
    } catch {
      return 0;
    }
  };
  const [skills, agents, commands] = await Promise.all([countDir("skills"), countDir("agents"), countDir("commands")]);

  const hooks = manifest.hooks ? Object.keys(manifest.hooks) : [];
  const mcpServers = manifest.mcpServers ? Object.keys(manifest.mcpServers) : [];
  const runtimeIsolation: PluginRuntimeIsolation = runtimeIsolationOf(manifest);
  const hasRuntime = runtimeIsolation !== "none";
  const contentHash = pluginContentHash(manifest, pluginDir);

  // Tool detection: scan the runtime module when available.
  let tools: string[] = [];
  const modRel = runtimeModulePath(manifest);
  if (pluginDir && modRel) {
    try {
      const src = await readFile(join(pluginDir, modRel), "utf-8");
      tools = scanRuntimeToolNames(src);
    } catch {
      /* unreadable module → leave tools empty, flagged partial below */
    }
  }
  const declaresTools = Array.isArray(manifest.permissions) ? manifest.permissions.includes("tools") : false;
  // Partial when the plugin says it registers tools but we couldn't enumerate
  // any (no dir to scan, unreadable module, or dynamic names).
  const toolsPartial = declaresTools && tools.length === 0;

  const ADVISORY: PluginPermission[] = ["network", "fileWrite", "bash"];
  const declaredPerms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const sideEffects = ADVISORY.filter((p) => declaredPerms.includes(p));

  const sideEffectFree = hooks.length === 0 && mcpServers.length === 0 && !hasRuntime && tools.length === 0 && !declaresTools && sideEffects.length === 0;

  const parts: string[] = [];
  if (tools.length > 0) parts.push(`registers ${tools.length} tool${tools.length > 1 ? "s" : ""} (${tools.join(", ")})`);
  else if (declaresTools) parts.push("registers custom tools (names may be incomplete)");
  if (hasRuntime) {
    parts.push(
      runtimeIsolation === "in-process"
        ? "replaces the agent loop (runtime, in-process — no worker sandbox)"
        : "replaces the agent loop (runtime, isolated worker)",
    );
  }
  if (mcpServers.length > 0) parts.push(`adds ${mcpServers.length} MCP server${mcpServers.length > 1 ? "s" : ""}`);
  if (hooks.length > 0) parts.push(`hooks: ${hooks.join(", ")}`);
  if (skills > 0) parts.push(`${skills} skill${skills > 1 ? "s" : ""}`);
  if (agents > 0) parts.push(`${agents} agent${agents > 1 ? "s" : ""}`);
  if (commands > 0) parts.push(`${commands} command${commands > 1 ? "s" : ""}`);
  if (sideEffects.length > 0) parts.push(`may ${sideEffects.join(" / ")}`);
  const summary = sideEffectFree ? "no side effects (skills only)" : parts.length > 0 ? parts.join("; ") : "no declared capabilities";

  return {
    name: manifest.name,
    displayName: manifest.displayName,
    description: manifest.description,
    version: manifest.version,
    author: manifest.author,
    contentHash,
    resources: { skills, agents, commands },
    hooks,
    mcpServers,
    hasRuntime,
    runtimeIsolation,
    tools,
    toolsPartial,
    sideEffects,
    sideEffectFree,
    summary,
  };
}

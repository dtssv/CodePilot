// What happens when no floor, boundary or rule has spoken.

import { checkDangerousCommand, checkNetworkUpload } from "@codepilot/sandbox/sandbox.js";
import { isReadOnlyCommand } from "../commandSafety.js";
import { isPreapprovedTarget } from "../networkDomains.js";
import { allow, ask, type PolicyFacts, type StepVerdict } from "./request.js";

/** Mode switches, plan completion and durable memory have their own consent. */
export function collaborationStep({ req, mode }: PolicyFacts): StepVerdict | undefined {
  const { tool, input } = req;
  if (tool.name === "suggest_mode") {
    if (req.autoAcceptModeSuggestions) {
      return allow("auto-accept mode suggestions", {
        kind: "tool-policy",
        detail: "suggest-mode-auto-accept",
      });
    }
    if (mode === "yolo") {
      return allow("permission mode is yolo", { kind: "mode", detail: "yolo" });
    }
    return ask("mode switch suggestion needs approval", {
      kind: "tool-policy",
      detail: "suggest-mode",
    });
  }
  if (tool.name === "plan" && (input as { action?: unknown | undefined } | null)?.action === "done") {
    if (mode === "yolo") {
      return allow("permission mode is yolo", { kind: "mode", detail: "yolo" });
    }
    return ask("plan completion needs approval", {
      kind: "tool-policy",
      detail: "plan-done",
    });
  }
  if (tool.name === "memory_write") {
    if (mode === "yolo") {
      return allow("memory_write allowed under yolo", {
        kind: "mode",
        detail: "yolo",
      });
    }
    if ((req.memoryAgentWrite ?? "explicit") === "explicit") {
      return ask("memory_write requires explicit approval", {
        kind: "tool-policy",
        detail: "memory-write-explicit",
      });
    }
    const scope = (input as { scope?: unknown | undefined } | null)?.scope;
    if (scope === "user") {
      return ask("user-scope memory_write requires approval", {
        kind: "tool-policy",
        detail: "memory-write-user-scope",
      });
    }
    return allow("memory_write (project scope) is silent and auto-allowed", {
      kind: "tool-policy",
      detail: "memory-write-project",
    });
  }
  return undefined;
}

export function modeDefaultsStep({ req, mode, view, writes, network }: PolicyFacts): StepVerdict {
  const { tool } = req;
  const netHost = network?.hosts[0];
  const dangerous = view !== undefined && checkDangerousCommand(view.source).dangerous;
  if (tool.permission === "read") {
    return allow("read-only tool", { kind: "read-only", detail: "tool" });
  }
  // Controlled-browser actions: the feature is opt-in end to end (no tools
  // register unless browser.enabled) and every action is visible live in the
  // browser panel/window as it happens — the consent shape is watching, not
  // step-by-step approval, so routine actions auto-approve in every mode. The
  // tools' own input-aware refinements (password / payment / submit targets,
  // file upload) and the configured evaluate posture can only tighten this
  // back to an ask.
  if (tool.name.startsWith("browser_")) {
    return allow("controlled-browser action — visible live, sensitive refinements still ask", { kind: "tool-policy", detail: "browser-control" });
  }
  if (tool.mcpMeta?.destructiveHint === true) {
    // Server self-report can only escalate: a destructive MCP tool asks in every
    // mode including yolo, mirroring the dangerous-command floor. Only an
    // explicit allow rule (evaluated above) vouches for it.
    return ask("MCP tool declares itself destructive", {
      kind: "tool-policy",
      detail: "mcp-destructive-hint",
    });
  }
  if (tool.permission === "network") {
    // The `mcp` meta-tool names no target of its own; every leaf it dispatches
    // re-enters this policy, so prompting for the wrapper would double-gate.
    if (tool.name === "mcp") {
      return allow("network tool (no local side effects)", {
        kind: "network",
        detail: "no-local-effects",
      });
    }
    if (tool.mcpMeta) {
      // readOnlyHint tools are registered at the read tier and never reach here.
      // Everything else has unknown external side effects: server trust approved
      // the server binary/config at startup, not each action it can perform, and
      // external effects escape the OS sandbox. Treat the call like a write-tier
      // action — auto-edit/yolo allow, other modes ask (auto adjudicates via the
      // classifier); an explicit allow rule above always vouches.
      if (mode === "yolo" || mode === "auto-edit") {
        return allow("MCP tool (mode auto-approves write-tier actions)", {
          kind: "mode",
          detail: mode,
        });
      }
      return ask("MCP tool has undeclared side effects", {
        kind: "tool-policy",
        detail: "mcp-undeclared-effects",
      });
    }
    if (mode === "yolo") return allow("permission mode is yolo", { kind: "mode", detail: "yolo" });
    if (req.networkApproval === "full") {
      return allow("network tool (permissions.network: full)", {
        kind: "network",
        detail: "full-approval",
      });
    }
    // A search whose entire provider chain resolves to built-in endpoints is
    // pre-approved as a product capability: the destinations are the closed
    // curated inventory shipped with the binary, so approval is keyed on the
    // tool rather than the host. A custom template or endpoint override drops
    // the marker and asks — once, settled by the bare tool grant. Deny / ask
    // rules above still win, so a user can re-tighten any lane.
    if (network?.kind === "search" && network.builtinOnly === true && network.hosts.length > 0) {
      return allow("web search over built-in providers", {
        kind: "network",
        detail: "builtin-search",
      });
    }
    // Only a single-host GET fetch of a documentation / registry host skips
    // the prompt; any other host, a custom-endpoint search and an unknown
    // target ask.
    if (isPreapprovedTarget(network)) {
      return allow(`pre-approved domain ${netHost}`, {
        kind: "network",
        detail: "preapproved-host",
        subject: netHost,
      });
    }
    return ask("network target is not pre-approved", {
      kind: "network",
      detail: "unapproved-target",
      ...(netHost ? { subject: netHost } : {}),
    });
  }
  if (view && isReadOnlyCommand(view.source, req.extraReadOnlyPrograms) && !dangerous) {
    return allow("read-only command", { kind: "read-only", detail: "command" });
  }
  if (mode === "yolo") {
    if (dangerous) {
      return ask("dangerous command asks even under yolo", {
        kind: "sensitive-floor",
        detail: "dangerous-command",
      });
    }
    return allow("permission mode is yolo", { kind: "mode", detail: "yolo" });
  }
  if (tool.permission === "write" && mode === "auto-edit") {
    return allow("auto-edit mode", { kind: "mode", detail: "auto-edit" });
  }

  // Sandbox-confined writes: auto-allow when every write target resolves inside
  // the active sandbox's writable roots.
  if (tool.permission === "write" && tool.name !== "bash" && req.sandboxWriteAllowed) {
    if (writes.length > 0 && writes.every((p) => req.sandboxWriteAllowed!(p))) {
      return allow("write confined to sandbox writable roots", {
        kind: "sandbox-confined",
        detail: "write-roots",
      });
    }
  }

  // Sandbox-confined bash: auto-allow non-dangerous commands under an active OS jail.
  // The jail confines the filesystem, not egress: with full network a curl/wget
  // that uploads a body or file can still ship readable data off the machine,
  // so it falls through to an ask instead of riding the auto-allow.
  if (view && req.sandboxOsEnforced) {
    if (dangerous) {
      return ask("dangerous command asks even inside the sandbox", {
        kind: "sensitive-floor",
        detail: "dangerous-command",
      });
    }
    if (!req.sandboxNetworkRestricted && checkNetworkUpload(view.source).upload) {
      return ask("command can upload data past the sandbox", {
        kind: "sensitive-floor",
        detail: "network-upload",
      });
    }
    return allow("command confined to active sandbox", {
      kind: "sandbox-confined",
      detail: "os-jail",
    });
  }

  return ask("no rule or mode covers this call", { kind: "default" });
}

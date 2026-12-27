// Deep validation of plugin tool definitions at registration time.
// A tool name violating provider wire constraints passes registration
// silently today and fails deep inside the API call with an opaque
// provider error — fail fast here with plugin attribution instead.
// Pure analysis: no execution, no I/O.
// @module plugins/toolDefValidation

import type { PluginToolDef } from "@codepilot/kernel/runtimeContract.js";

/** Provider wire constraint shared by Anthropic and OpenAI tool naming:
 * letters, digits, underscore, hyphen, 1-64 chars. Names outside this
 * alphabet are rejected by the API — registering them is never viable. */
const TOOL_NAME_WIRE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

interface ToolDefProblem {
  severity: "error" | "warning";
  message: string;
}

/** Validate a plugin tool definition. Errors make the tool unregistrable
 * (wire-incompatible or unusable); warnings degrade model use but are
 * tolerable. `pluginName` is attribution context, not a namespace
 * requirement — collisions are the registry's concern, not validation's. */
export function validatePluginToolDef(def: PluginToolDef, pluginName?: string): ToolDefProblem[] {
  const problems: ToolDefProblem[] = [];
  const by = pluginName ? `plugin "${pluginName}"` : "a plugin";
  const name = typeof def?.name === "string" ? def.name.trim() : "";

  if (!name) {
    problems.push({
      severity: "error",
      message: `tool registered by ${by} is missing a name`,
    });
    return problems; // further checks meaningless without a name
  }
  if (!TOOL_NAME_WIRE_PATTERN.test(name)) {
    problems.push({
      severity: "error",
      message:
        `tool "${name}" registered by ${by} violates the provider wire constraint ` +
        `(${TOOL_NAME_WIRE_PATTERN.source}) — the API would reject it deep in a request; ` +
        `use letters, digits, underscore, hyphen, max 64 chars`,
    });
  }
  if (typeof def.description !== "string" || def.description.trim().length === 0) {
    problems.push({
      severity: "warning",
      message: `tool "${name}" registered by ${by} has no description — the model cannot decide when to use it`,
    });
  }
  const params = def.parameters;
  if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params))) {
    problems.push({
      severity: "error",
      message: `tool "${name}" registered by ${by} has a non-object parameters schema`,
    });
  } else if (params && typeof params === "object" && params.type !== undefined && params.type !== "object") {
    problems.push({
      severity: "warning",
      message: `tool "${name}" registered by ${by} declares parameters.type "${String(params.type)}" — object schemas are what providers expect at the top level`,
    });
  }
  if (typeof def.execute !== "function") {
    problems.push({
      severity: "error",
      message: `tool "${name}" registered by ${by} has no execute function`,
    });
  }
  if (def.permission !== undefined && !["read", "write", "execute", "network"].includes(def.permission)) {
    problems.push({
      severity: "error",
      message: `tool "${name}" registered by ${by} declares unknown permission tier "${String(def.permission)}"`,
    });
  }
  const domain = def.permissionDomain;
  if (domain !== undefined) {
    const shape = typeof domain === "object" && domain !== null && !Array.isArray(domain) ? (domain as Record<string, unknown>) : undefined;
    const kind = shape?.kind;
    if (!shape || (kind !== "path" && kind !== "content" && kind !== "multi-target")) {
      problems.push({
        severity: "error",
        message: `tool "${name}" registered by ${by} declares an unknown permissionDomain kind`,
      });
    } else if (kind === "path") {
      if (typeof shape.inputField !== "string" || shape.inputField.trim() === "") {
        problems.push({
          severity: "error",
          message: `tool "${name}" registered by ${by} declares a path permissionDomain without a non-empty inputField`,
        });
      }
      if (shape.streamingPrecheck !== undefined && shape.streamingPrecheck !== true) {
        problems.push({
          severity: "error",
          message: `tool "${name}" registered by ${by} declares a permissionDomain streamingPrecheck value other than true`,
        });
      }
    }
  }
  return problems;
}

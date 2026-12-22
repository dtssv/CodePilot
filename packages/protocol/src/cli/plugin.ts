// `codepilot plugin` — plugin development commands. validate is a purely
// offline static scan: no session starts, no provider is contacted, and the
// plugin's own code never executes.

import { resolve } from "node:path";
import { validatePlugin, validatePluginLoad, formatValidationReport, parsePluginManifest } from "@codepilot/core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

function pluginHelp(): string {
  return `codepilot plugin — plugin development commands

Usage:
  codepilot plugin validate <path> [--json] [--load]
      Statically scan the plugin rooted at <path> (the directory containing
      plugin.json). Checks: manifest schema, hook matcher regexes, shadowed
      handlers, tier placement, permission declarations vs shipped
      capabilities, prompt-section conflicts, module file existence.
      No session starts and no plugin code executes.

      --load additionally constructs the plugin's runtime inside the real
      isolated worker — proving the module parses and create() returns.
      This executes plugin code (inside worker isolation only), which is
      why it is opt-in.

Exit codes:
  0  pass — no errors, no warnings
  1  warnings only
  2  errors (or unparseable/missing manifest)
`;
}

export async function cmdPlugin(
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<number> {
  const sub = positional[0];
  if (!sub || sub === "help" || sub === "--help") {
    process.stdout.write(pluginHelp() + "\n");
    return sub ? 0 : 2;
  }
  switch (sub) {
    case "validate": {
      const target = positional[1];
      if (!target) {
        process.stderr.write("usage: codepilot plugin validate <path> [--json]\n");
        return 2;
      }
      const report = await validatePlugin(resolve(target));
      if (flags["load"] === true) {
        // The load probe needs the manifest; when the static scan already
        // failed to parse it, there is nothing to load and the scan's error
        // carries the report.
        try {
          const manifestText = await readFile(join(resolve(target), "plugin.json"), "utf-8");
          const parsed = parsePluginManifest(manifestText);
          if (parsed.ok) {
            report.issues.push(...await validatePluginLoad(resolve(target), parsed.manifest));
            report.ok = !report.issues.some((i) => i.severity === "error");
          }
        } catch {
          /* unreadable manifest already errored in the static scan */
        }
      }
      if (flags["json"] === true) {
        process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } else {
        process.stdout.write(formatValidationReport(report) + "\n");
      }
      const hasError = report.issues.some((i) => i.severity === "error");
      if (hasError) return 2;
      return report.issues.length > 0 ? 1 : 0;
    }
    default:
      process.stderr.write(`unknown plugin command: ${sub}\n\n${pluginHelp()}\n`);
      return 2;
  }
}

// Declarative tool-surface contract audit: exposure and permission-domain
// metadata are part of every production tool definition, and stream-time
// permission pre-adjudication is derived from that metadata rather than from
// a separate name list. Enumeration starts at real registration paths so a
// newly registered tool enters the audit automatically.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserTools } from "@codepilot/browser/tools.js";
import { createReportResultTool, createReportResultCapture } from "@codepilot/subagent/reportResultTool.js";
import { buildSubagentToolRegistry } from "@codepilot/subagent/subagentTools.js";
import { streamingPermissionPrecheckField } from "@codepilot/toolkernel/permissionDomain.js";
import { zodToJsonSchema, type ToolDef } from "@codepilot/toolkernel/types.js";
import { registerBuiltinsForTest, MAX_GATE_CONFIG } from "./builtinHostHarness.js";

describe("tool permission-domain contract", () => {
  let dir = "";

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  function productionTools(): ToolDef[] {
    dir = mkdtempSync(join(tmpdir(), "cp-domain-audit-"));
    const sessionTools = registerBuiltinsForTest(MAX_GATE_CONFIG, dir).tools;
    const subagentRegistry = buildSubagentToolRegistry("worker", {
      getManager: () => null,
      getCwd: () => dir,
    });
    const subagentTools = subagentRegistry
      .names()
      .map((n) => subagentRegistry.get(n))
      .filter((t): t is ToolDef => t !== undefined);
    const browserTools = createBrowserTools({
      manager: {} as never,
      getConfig: () => undefined,
    });
    const reportResult = createReportResultTool(
      { type: "object" },
      createReportResultCapture(),
    );
    const byName = new Map<string, ToolDef>();
    for (const tool of [...sessionTools, ...subagentTools, ...browserTools, reportResult]) {
      if (!byName.has(tool.name)) byName.set(tool.name, tool as ToolDef);
    }
    return [...byName.values()];
  }

  it("every production tool declares both exposure and permission domain", () => {
    const missing = productionTools()
      .filter((t) => t.exposure === undefined || t.permissionDomain === undefined)
      .map((t) => [
        t.name,
        t.exposure === undefined ? "exposure" : "",
        t.permissionDomain === undefined ? "permissionDomain" : "",
      ].filter(Boolean).join(":"));
    expect(missing).toEqual([]);
  });

  it("stream-precheck eligibility derived from declarations is exactly the single-path write pair", () => {
    // This pair is the behavioral oracle: write_file and edit_file already
    // pre-adjudicate while their content streams. Deriving eligibility from
    // the registry and comparing the derived set with that oracle is the
    // semantic-equivalence gate — any added or lost recipient is a visible
    // behavioral diff here.
    const eligible = productionTools()
      .filter((t) => streamingPermissionPrecheckField(t) !== undefined)
      .map((t) => t.name)
      .sort();
    expect(eligible).toEqual(["edit_file", "write_file"]);
  });

  it("path domains name a root string input field present in the tool schema", () => {
    const invalid = productionTools()
      .filter((t) => t.permissionDomain?.kind === "path")
      .filter((t) => {
        const domain = t.permissionDomain;
        if (domain?.kind !== "path") return false;
        const schema = zodToJsonSchema(t.inputSchema) as {
          properties?: Record<string, { type?: unknown }>;
        };
        return schema.properties?.[domain.inputField]?.type !== "string";
      })
      .map((t) => `${t.name}:${t.permissionDomain?.kind === "path" ? t.permissionDomain.inputField : ""}`);
    expect(invalid).toEqual([]);
  });
});

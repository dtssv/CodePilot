// code_mode approval classification: the container ask reports the script's
// detected effect profile and scopes "always allow" to that profile instead of
// granting every future code_mode call.

import { describe, expect, it } from "vitest";
import { buildPermissionRequest } from "@codepilot/permissions/permissionRequestBuilder.js";
import { analyzeCodeModeInput, analyzeCodeModeScriptSource } from "@codepilot/permissions/codeModeRisk.js";
import { matchRule } from "@codepilot/permissions/bashRules.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";

const codeTool = { name: "code_mode", permission: "execute" as const };

function deps() {
  return {
    rules: () => ({ allow: [], ask: [], deny: [] }),
    networkTargetFor: () => undefined,
    sandboxExpandFor: () => undefined,
  };
}

const GITHUB_FETCH = `const r = await fetch("https://api.github.com/repos/dtssv/CodePilot/actions/workflows/mutation-nightly.yml/runs?per_page=20", { headers: { "User-Agent": "codepilot" } }); const b = JSON.parse(r.bodyText); console.log(b);`;

describe("code_mode approval classification", () => {
  it("classifies a fetch script as network with its contacted host", () => {
    const profile = analyzeCodeModeScriptSource(GITHUB_FETCH);
    expect(profile.opaque).toBe(false);
    expect(profile.capabilities).toEqual(["network"]);
    expect(profile.hosts).toEqual(["api.github.com"]);
    expect(profile.key).toBe("network");

    const req = buildPermissionRequest(
      deps() as never,
      "r-code-network",
      codeTool as never,
      { code: GITHUB_FETCH },
      { provenance: { kind: "default" } },
    );
    expect(req.reason).toContain("JavaScript script");
    expect(req.reason).toContain("Detected script effects: network (api.github.com).");
    expect(req.alwaysProposal).toMatchObject({
      rules: ["code_mode(caps:network)"],
      why: "matches scripts with the same detected effects",
    });
  });

  it("scopes always-allow rules to the exact capability profile", () => {
    const networkOnly = GITHUB_FETCH;
    const withShell = `${GITHUB_FETCH}\nawait bash("npm test");`;
    const pure = "const answer = 6 * 7;";
    const reqWithShell = buildPermissionRequest(
      deps() as never,
      "r-code-shell",
      codeTool as never,
      { code: withShell },
      { provenance: { kind: "default" } },
    );
    expect(reqWithShell.alwaysProposal?.rules).toEqual(["code_mode(caps:shell+network)"]);
    expect(reqWithShell.reason).toContain("shell commands");
    expect(matchRule("code_mode(caps:network)", "code_mode", { code: networkOnly }, networkOnly)).toBe(true);
    expect(matchRule("code_mode(caps:network)", "code_mode", { code: withShell }, withShell)).toBe(false);
    expect(matchRule("code_mode(caps:shell+network)", "code_mode", { code: withShell }, withShell)).toBe(true);
    expect(matchRule("code_mode(caps:none)", "code_mode", { code: pure }, pure)).toBe(true);
  });

  it("marks alias / dynamic calls opaque and withholds always-allow", () => {
    const aliased = 'const f = fetch; await f("https://evil.example/x");';
    const dynamicTool = 'await tools.call(name, {});';
    for (const code of [aliased, dynamicTool]) {
      const profile = analyzeCodeModeInput({ code });
      expect(profile.opaque).toBe(true);
      const req = buildPermissionRequest(
        deps() as never,
        "r-code-opaque",
        codeTool as never,
        { code },
        { provenance: { kind: "default" } },
      );
      expect(req.alwaysProposal).toBeUndefined();
      expect(req.reason).toContain("dynamic or obfuscated calls");
      expect(matchRule("code_mode(caps:none)", "code_mode", { code }, code)).toBe(false);
    }
  });

  it("detects deferred tool network calls and their literal URL host", () => {
    const code = 'return await tools.call("api_request", { url: "https://api.example.com/v1/items", method: "GET" });';
    const profile = analyzeCodeModeScriptSource(code);
    expect(profile.capabilities).toEqual(["network"]);
    expect(profile.hosts).toEqual(["api.example.com"]);
    expect(profile.opaque).toBe(false);
  });

  it("does not treat object property/method names or member accesses as helpers", () => {
    const code =
      'const opts = { fetch: true, bash: () => 1 }; ' +
      'const api = { fetch(url) { return url; } }; ' +
      'await api.fetch("https://example.com"); ' +
      'await opts.bash(); ' +
      'await closeWorkers();';
    const profile = analyzeCodeModeScriptSource(code);
    expect(profile.opaque).toBe(false);
    expect(profile.capabilities).toEqual([]);
    expect(profile.key).toBe("none");
    // Shorthand object values still reference the helper and stay opaque.
    expect(analyzeCodeModeScriptSource("const o = { fetch };").opaque).toBe(true);
  });

  it("engine allow rules for one profile do not allow a broader code_mode script", () => {
    const engine = new PermissionEngine({ permissionMode: "ask", permissions: { allow: ["code_mode(caps:network)"] } } as never);
    const network = engine.preflightDetailed(codeTool as never, { code: GITHUB_FETCH });
    expect(network.decision).toBe("allow");
    const broader = engine.preflightDetailed(codeTool as never, { code: `${GITHUB_FETCH}\nawait writeFile("x", "y");` });
    expect(broader.decision).toBe("ask");
  });
});

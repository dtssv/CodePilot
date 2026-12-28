// The web UI localizes sandbox refusals by matching these strings verbatim
// (apps/web/src/state/toolResultDisplay.ts). Any wording drift here must fail
// loudly — a silent mismatch degrades the UI to untranslated raw English.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assertPathAllowed } from "../src/pathEnforcement.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

function policy(mode: "read-only" | "workspace-write", writableRoots: string[] = []): ResolvedSandbox {
  return {
    mode,
    writableRoots,
    network: true,
    networkPolicy: { mode: "full", allow: [], allowPorts: [], denyLog: false },
  } as ResolvedSandbox;
}

describe("sandbox refusal message contract", () => {
  it("sensitive-read refusal is verbatim UI-matchable", () => {
    const npmrc = join(homedir(), ".npmrc");
    const r = assertPathAllowed(npmrc, "read", policy("workspace-write", ["/home/x/proj"]), "/home/x/proj");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(`sandbox: reading ${npmrc} is blocked (sensitive path). Ask the user to provide the needed information directly.`);
  });

  it("read-only write refusal is verbatim UI-matchable", () => {
    const target = resolve("/tmp/x.txt");
    const r = assertPathAllowed(target, "write", policy("read-only"), resolve("/tmp"));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(`sandbox: mode is read-only; writing ${target} is not allowed.`);
  });

  it("outside-roots refusal is verbatim UI-matchable", () => {
    const target = resolve("/elsewhere/x.txt");
    const root = resolve("/tmp/proj");
    const r = assertPathAllowed(target, "write", policy("workspace-write", [root]), resolve("/tmp"));
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(
      `sandbox: writing ${target} is outside the writable roots (${root}). Add it to sandbox.writablePaths or sandbox.mode="off" to allow.`,
    );
  });
});

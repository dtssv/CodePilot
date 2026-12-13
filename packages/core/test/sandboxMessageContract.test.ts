// The web UI localizes sandbox refusals by matching these strings verbatim
// (apps/web/src/state/toolResultDisplay.ts). Any wording drift here must fail
// loudly — a silent mismatch degrades the UI to untranslated raw English.

import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertPathAllowed } from "@codepilot/sandbox/pathEnforcement.js";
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
    expect(r.reason).toBe(
      `sandbox: reading ${npmrc} is blocked (sensitive path). Ask the user to provide the needed information directly.`,
    );
  });

  it("read-only write refusal is verbatim UI-matchable", () => {
    const r = assertPathAllowed("/tmp/x.txt", "write", policy("read-only"), "/tmp");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("sandbox: mode is read-only; writing /tmp/x.txt is not allowed.");
  });

  it("outside-roots refusal is verbatim UI-matchable", () => {
    const r = assertPathAllowed("/elsewhere/x.txt", "write", policy("workspace-write", ["/tmp/proj"]), "/tmp");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(
      'sandbox: writing /elsewhere/x.txt is outside the writable roots (/tmp/proj). Add it to sandbox.writablePaths or sandbox.mode="off" to allow.',
    );
  });
});

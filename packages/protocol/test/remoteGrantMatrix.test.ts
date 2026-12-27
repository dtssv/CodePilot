import { describe, expect, it } from "vitest";
import type { RemoteGrant } from "@codepilot/core";
import { assertRemoteMethodAllowed, REMOTE_METHOD_CAPS } from "../src/server.js";
import { canonicalMethod, LEGACY_METHOD_ALIASES } from "../src/server/legacyAliases.js";
import { METHOD_PARAM_SCHEMAS } from "../src/server/wireSchemas.js";

const ALL = ["prompt", "cancel", "follow", "answer", "manage"] as const;

function grant(caps: RemoteGrant["caps"]): RemoteGrant {
  return {
    token: "t",
    createdAt: 0,
    expiresAt: Date.now() + 60_000,
    cwd: "/work",
    caps,
  };
}

function needFor(method: string): RemoteGrant["caps"][number] | "any" | "deny" {
  return REMOTE_METHOD_CAPS[canonicalMethod(method)] ?? "deny";
}

const METHODS = [...new Set([...Object.keys(METHOD_PARAM_SCHEMAS), ...Object.keys(LEGACY_METHOD_ALIASES), ...Object.keys(REMOTE_METHOD_CAPS)])].sort();

describe("remote grant method matrix", () => {
  it("covers every registered method", () => {
    expect(METHODS.length).toBeGreaterThan(150);
  });

  for (const method of METHODS) {
    for (const cap of ALL) {
      it(`${method} with only ${cap}`, () => {
        const g = grant([cap]);
        const need = needFor(method);
        const allowed = need === "any" || need === cap;
        if (allowed) expect(() => assertRemoteMethodAllowed(g, canonicalMethod(method))).not.toThrow();
        else expect(() => assertRemoteMethodAllowed(g, canonicalMethod(method))).toThrow();
      });
    }
  }

  it("a follow grant cannot delete, archive, or rename", () => {
    const g = grant(["follow", "prompt", "cancel", "answer"]);
    expect(() => assertRemoteMethodAllowed(g, "session/list")).not.toThrow();
    expect(() => assertRemoteMethodAllowed(g, "session/delete")).toThrow(/manage/);
    expect(() => assertRemoteMethodAllowed(g, "session/archive")).toThrow(/manage/);
    expect(() => assertRemoteMethodAllowed(g, "session/rename")).toThrow(/manage/);
  });
});

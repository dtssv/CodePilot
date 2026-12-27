// The PermissionCheck adjudication chain: tier ordering, cross-tier strictness
// monotonicity, same-tier override, observer neutralization, and failure
// semantics. Hooks are node scripts so the suite runs identically everywhere.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookEntryConfig, PermissionCheckHookInput } from "@codepilot/contracts/hooks.js";
import { HookEngine } from "../src/hookEngine.js";
import { effectiveHookTier } from "../src/hookAdjudication.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-adj-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Command hook emitting the given JSON decision, via a shell script so the
 * invocation needs no nested quoting on any platform. */
function decisionHook(file: string, decision: string, extra = ""): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho '{"decision":"${decision}"${extra}}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

/** Hook recording the order it ran in a shared file, then deciding. */
function orderHook(file: string, tag: string, decision: string, orderFile: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho "${tag}" >> "${orderFile}"\necho '{"decision":"${decision}"}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

const INPUT: PermissionCheckHookInput = {
  event: "PermissionCheck",
  tool: "write_file",
  input: { path: "x.txt" },
  primaryArg: "x.txt",
  cwd: "/repo",
  internalDecision: "ask",
  internalReason: "default ask",
  provenanceKind: "default",
};

function engine(entries: HookEntryConfig[]): HookEngine {
  const e = new HookEngine({ PermissionCheck: entries }, dir);
  e.setTrustInert();
  return e;
}

describe("PermissionCheck adjudication chain", () => {
  it("returns undefined when no entries match the tool", async () => {
    const e = engine([{ matcher: "^bash$", command: decisionHook("nm.sh", "deny") }]);
    expect(await e.runPermissionCheck(INPUT)).toBeUndefined();
  });

  it("a single allow verdict settles the ask without a prompt", async () => {
    const e = engine([{ matcher: "*", command: decisionHook("a.sh", "allow") }]);
    const r = await e.runPermissionCheck(INPUT);
    expect(r?.decision).toBe("allow");
  });

  it("managed hooks execute before user hooks regardless of config order", async () => {
    const orderFile = join(dir, "order.txt");
    const e = engine([
      {
        matcher: "*",
        command: orderHook("u.sh", "user", "ask", orderFile),
        provenance: { kind: "config", layer: "user" },
      },
      {
        matcher: "*",
        command: orderHook("m.sh", "managed", "ask", orderFile),
        provenance: { kind: "config", layer: "managed" },
      },
    ]);
    await e.runPermissionCheck(INPUT);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(orderFile, "utf8").trim().split("\n")).toEqual(["managed", "user"]);
  });

  it("a managed deny is final: lower tiers never execute", async () => {
    const orderFile = join(dir, "order2.txt");
    const e = engine([
      {
        matcher: "*",
        command: orderHook("md.sh", "managed", "deny", orderFile),
        provenance: { kind: "config", layer: "managed" },
      },
      {
        matcher: "*",
        command: orderHook("ua.sh", "user", "allow", orderFile),
        provenance: { kind: "config", layer: "user" },
      },
    ]);
    const r = await e.runPermissionCheck(INPUT);
    expect(r?.decision).toBe("deny");
    const { existsSync, readFileSync } = await import("node:fs");
    // Only the managed hook ran — the user hook cannot loosen the floor, so
    // executing it at all would be pure cost.
    expect(readFileSync(orderFile, "utf8").trim()).toBe("managed");
    expect(existsSync(orderFile)).toBe(true);
    expect(r?.rewrites.some((x) => x.includes("skipped"))).toBe(true);
  });

  it("within one tier the last word wins: a later peer may override", async () => {
    const e = engine([
      { matcher: "*", command: decisionHook("d1.sh", "deny") },
      { matcher: "*", command: decisionHook("d2.sh", "allow") },
    ]);
    const r = await e.runPermissionCheck(INPUT);
    expect(r?.decision).toBe("allow");
  });

  it("a lower tier may tighten a higher tier's allow", async () => {
    const e = engine([
      {
        matcher: "*",
        command: decisionHook("ma.sh", "allow"),
        provenance: { kind: "config", layer: "managed" },
      },
      {
        matcher: "*",
        command: decisionHook("ud.sh", "deny", `,"reason":"user policy"`),
        provenance: { kind: "config", layer: "user" },
      },
    ]);
    const r = await e.runPermissionCheck(INPUT);
    expect(r?.decision).toBe("deny");
    expect(r?.reason).toBe("user policy");
  });

  it("observer output is neutralized before adjudication and surfaced as a warning", async () => {
    const e = engine([
      {
        matcher: "*",
        command: decisionHook("ob.sh", "deny"),
        mode: "observer",
      },
    ]);
    const warnings: string[] = [];
    e.onWarning = (m) => warnings.push(m);
    const r = await e.runPermissionCheck(INPUT);
    // The runner strips every effect channel an observer emits, so the chain
    // sees a clean no-opinion — the ask survives — and the attempt surfaces
    // through the engine's warning channel rather than silently.
    expect(r?.decision).toBe("ask");
    expect(warnings.some((w) => w.includes("observer"))).toBe(true);
  });

  it("a crashing hook is skipped by default — the internal ask remains", async () => {
    writeFileSync(join(dir, "crash.sh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
    const e = engine([{ matcher: "*", command: `sh crash.sh` }]);
    const r = await e.runPermissionCheck(INPUT);
    expect(r?.decision).toBe("ask");
    expect(r?.warnings.length).toBeGreaterThan(0);
  });

  it("failClosed: true turns a crash into a chain-level deny", async () => {
    writeFileSync(join(dir, "crash2.sh"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });
    const e = engine([{ matcher: "*", command: `sh crash2.sh`, failClosed: true }]);
    const r = await e.runPermissionCheck(INPUT);
    expect(r?.decision).toBe("deny");
    expect(r?.reason).toContain("failClosed");
  });
});

describe("tier derivation", () => {
  it("managed config layer derives managed; plugin derives builtin; else user", () => {
    expect(
      effectiveHookTier({
        matcher: "*",
        provenance: { kind: "config", layer: "managed" },
      }),
    ).toBe("managed");
    expect(
      effectiveHookTier({
        matcher: "*",
        provenance: { kind: "plugin", name: "p" },
      }),
    ).toBe("builtin");
    expect(
      effectiveHookTier({
        matcher: "*",
        provenance: { kind: "config", layer: "user" },
      }),
    ).toBe("user");
    expect(
      effectiveHookTier({
        matcher: "*",
        provenance: { kind: "config", layer: "repo" },
      }),
    ).toBe("user");
    expect(effectiveHookTier({ matcher: "*" })).toBe("user");
  });

  it("explicit tier may de-escalate but never self-promote", () => {
    // user-layer hook claiming managed: the claim is ignored.
    expect(
      effectiveHookTier({
        matcher: "*",
        tier: "managed",
        provenance: { kind: "config", layer: "user" },
      }),
    ).toBe("user");
    // managed hook may step down to user.
    expect(
      effectiveHookTier({
        matcher: "*",
        tier: "user",
        provenance: { kind: "config", layer: "managed" },
      }),
    ).toBe("user");
    // plugin (builtin) claiming managed: ignored.
    expect(
      effectiveHookTier({
        matcher: "*",
        tier: "managed",
        provenance: { kind: "plugin" },
      }),
    ).toBe("builtin");
  });
});

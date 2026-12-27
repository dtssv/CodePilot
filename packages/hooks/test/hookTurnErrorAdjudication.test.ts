// The TurnError adjudication chain: hooks adjudicate whether a failed provider
// turn retries or ends. Tier ordering, end-monotonicity across tiers, delay
// clamping, failure semantics, and audit annotations.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookEntryConfig, TurnErrorHookInput } from "@codepilot/contracts/hooks.js";
import { HookEngine } from "../src/hookEngine.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-turnerr-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function outputHook(file: string, json: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho '${json}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

function orderHook(file: string, tag: string, json: string, orderFile: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho "${tag}" >> "${orderFile}"\necho '${json}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

function crashHook(file: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\nexit 1\n`, {
    mode: 0o755,
  });
  return `sh ${file}`;
}

const RETRY_INPUT: TurnErrorHookInput = {
  event: "TurnError",
  failureKind: "transient",
  error: "503 overloaded",
  attempt: 1,
  turnRetries: 3,
  kernelDecision: "retry",
  kernelDelayMs: 1000,
  cwd: "/repo",
};

const END_INPUT: TurnErrorHookInput = {
  ...RETRY_INPUT,
  attempt: 3,
  kernelDecision: "end",
  kernelDelayMs: 0,
};

function engine(entries: HookEntryConfig[]): HookEngine {
  const e = new HookEngine({ TurnError: entries }, dir);
  e.setTrustInert();
  return e;
}

describe("TurnError adjudication chain", () => {
  it("returns undefined when no entries match the failure kind", async () => {
    const e = engine([
      {
        matcher: "^fatal$",
        command: outputHook("nm.sh", '{"decision":"end"}'),
      },
    ]);
    expect(await e.runTurnError(RETRY_INPUT)).toBeUndefined();
  });

  it("no-opinion hooks leave the kernel decision untouched", async () => {
    const e = engine([{ matcher: "*", command: outputHook("noop.sh", "{}") }]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.decision).toBe("retry");
    expect(r?.delayMs).toBe(1000);
    expect(r?.overridden).toBe(false);
  });

  it("a hook may tighten retry to end", async () => {
    const e = engine([
      {
        matcher: "*",
        command: outputHook("end.sh", '{"decision":"end","reason":"cost cap"}'),
      },
    ]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.decision).toBe("end");
    expect(r?.reason).toBe("cost cap");
    expect(r?.overridden).toBe(true);
  });

  it("a hook may loosen end to retry when the kernel gave up", async () => {
    const e = engine([
      {
        matcher: "*",
        command: outputHook("re.sh", '{"decision":"retry","delayMs":5000}'),
      },
    ]);
    const r = await e.runTurnError(END_INPUT);
    expect(r?.decision).toBe("retry");
    expect(r?.delayMs).toBe(5000);
  });

  it("managed hooks execute before user hooks regardless of config order", async () => {
    const orderFile = join(dir, "order.txt");
    const e = engine([
      {
        matcher: "*",
        command: orderHook("u.sh", "user", "{}", orderFile),
        provenance: { kind: "config", layer: "user" },
      },
      {
        matcher: "*",
        command: orderHook("m.sh", "managed", "{}", orderFile),
        provenance: { kind: "config", layer: "managed" },
      },
    ]);
    await e.runTurnError(RETRY_INPUT);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(orderFile, "utf8").trim().split("\n")).toEqual(["managed", "user"]);
  });

  it("a managed end is final: lower tiers never execute and cannot retry", async () => {
    const orderFile = join(dir, "order2.txt");
    const e = engine([
      {
        matcher: "*",
        command: orderHook("m2.sh", "managed", '{"decision":"end"}', orderFile),
        provenance: { kind: "config", layer: "managed" },
      },
      {
        matcher: "*",
        command: orderHook("u2.sh", "user", '{"decision":"retry"}', orderFile),
        provenance: { kind: "config", layer: "user" },
      },
    ]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.decision).toBe("end");
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(orderFile, "utf8").trim().split("\n")).toEqual(["managed"]);
    expect(r?.rewrites.some((x) => x.includes("higher-tier end is final"))).toBe(true);
  });

  it("a same-tier later hook may override an earlier one", async () => {
    const e = engine([
      {
        matcher: "*",
        command: outputHook("e1.sh", '{"decision":"end"}'),
        provenance: { kind: "config", layer: "user" },
      },
      {
        matcher: "*",
        command: outputHook("e2.sh", '{"decision":"retry","delayMs":2000}'),
        provenance: { kind: "config", layer: "user" },
      },
    ]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.decision).toBe("retry");
  });

  it("a hook delay below the running delay is clamped upward, never lowered", async () => {
    const e = engine([
      {
        matcher: "*",
        command: outputHook("cl.sh", '{"decision":"retry","delayMs":10}'),
      },
    ]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.delayMs).toBe(1000);
    expect(r?.rewrites.some((x) => x.includes("clamped"))).toBe(true);
  });

  it("a crashing failClosed hook ends the turn", async () => {
    const e = engine([{ matcher: "*", command: crashHook("fc.sh"), failClosed: true }]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.decision).toBe("end");
    expect(r?.warnings.some((w) => w.includes("failClosed"))).toBe(true);
  });

  it("a crashing ordinary hook is skipped with a warning", async () => {
    const e = engine([{ matcher: "*", command: crashHook("ok.sh") }]);
    const r = await e.runTurnError(RETRY_INPUT);
    expect(r?.decision).toBe("retry");
    expect(r?.warnings.length).toBeGreaterThan(0);
  });
});

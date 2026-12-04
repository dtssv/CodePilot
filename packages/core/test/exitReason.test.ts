// Exit-reason persistence: write/consume round trip, consume-once semantics,
// corruption tolerance, and pipe-error discrimination.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  clearExitReason,
  consumeExitReason,
  isTerminalPipeError,
  writeExitReason,
} from "../src/session/exitReason.js";

describe("writeExitReason/consumeExitReason", () => {
  it("round-trips a terminal-death reason", () => {
    writeExitReason({
      kind: "terminal-death",
      detail: "write EPIPE on stdout",
      at: new Date().toISOString(),
      code: 129,
    });
    const r = consumeExitReason();
    expect(r?.kind).toBe("terminal-death");
    expect(r?.detail).toContain("EPIPE");
    expect(r?.code).toBe(129);
  });

  it("consumed exactly once — a stale reason never double-surfaces", () => {
    writeExitReason({ kind: "crash", detail: "boom", at: new Date().toISOString() });
    expect(consumeExitReason()?.kind).toBe("crash");
    expect(consumeExitReason()).toBeUndefined();
  });

  it("absent file yields undefined", () => {
    // After the consume-once test the file is gone.
    expect(consumeExitReason()).toBeUndefined();
  });
});

describe("clearExitReason", () => {
  it("a clean shutdown supersedes the speculative crash record", () => {
    // processGuards writes a crash reason when it swallows; the process
    // survives and exits cleanly — the record must not surface next start.
    writeExitReason({ kind: "crash", detail: "uncaughtException: x", at: new Date().toISOString() });
    clearExitReason();
    expect(consumeExitReason()).toBeUndefined();
  });
});

describe("isTerminalPipeError", () => {
  it("recognises EPIPE and EIO as terminal pipe deaths", () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const eio = Object.assign(new Error("write EIO"), { code: "EIO" });
    expect(isTerminalPipeError(epipe)).toBe(true);
    expect(isTerminalPipeError(eio)).toBe(true);
  });

  it("rejects other errors and non-errors", () => {
    expect(isTerminalPipeError(new Error("plain"))).toBe(false);
    expect(isTerminalPipeError(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe(false);
    expect(isTerminalPipeError("EPIPE")).toBe(false);
    expect(isTerminalPipeError(undefined)).toBe(false);
  });
});

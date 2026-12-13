// Branch-matrix tests for stderr capture: chunk type conversion, ANSI
// stripping, backlog delivery, and listener dispatch.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installStderrCapture, onCapturedStderr } from "../src/stderrCapture.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function logPath(): string {
  const d = mkdtempSync(join(tmpdir(), "cptui-err-"));
  dirs.push(d);
  return join(d, "stderr.log");
}

describe("installStderrCapture branch matrix", () => {
  it("string chunks are ANSI-stripped and delivered; the log file carries raw text", async () => {
    const log = logPath();
    const restore = installStderrCapture(log);
    const seen: string[] = [];
    const unsub = onCapturedStderr((t) => seen.push(t));
    process.stderr.write("plain note\n");
    process.stderr.write("[31mred alert[0m\n");
    restore();
    unsub();
    expect(seen).toContain("plain note");
    expect(seen).toContain("red alert");
    expect(seen.join()).not.toContain("[31m");
    const raw = readFileSync(log, "utf-8");
    expect(raw).toContain("plain note");
  });

  it("Uint8Array chunks convert through the encoding arm", () => {
    const log = logPath();
    const restore = installStderrCapture(log);
    const seen: string[] = [];
    const unsub = onCapturedStderr((t) => seen.push(t));
    process.stderr.write(new Uint8Array(Buffer.from("bytes note\n", "utf-8")));
    restore();
    unsub();
    expect(seen).toContain("bytes note");
  });

  it("with no listeners, text backlogs and flushes to the first subscriber", () => {
    const log = logPath();
    const restore = installStderrCapture(log);
    process.stderr.write("early note\n");
    const seen: string[] = [];
    const unsub = onCapturedStderr((t) => seen.push(t));
    restore();
    unsub();
    expect(seen).toEqual(["early note"]);
  });

  it("the write callback fires; restore returns stderr to passthrough", () => {
    const log = logPath();
    const restore = installStderrCapture(log);
    let called = false;
    process.stderr.write("cb note\n", () => {
      called = true;
    });
    restore();
    expect(called).toBe(true);
    const seen: string[] = [];
    const unsub = onCapturedStderr((t) => seen.push(t));
    process.stderr.write("after restore\n");
    unsub();
    expect(seen.some((t) => t.includes("after restore"))).toBe(false);
  });
});

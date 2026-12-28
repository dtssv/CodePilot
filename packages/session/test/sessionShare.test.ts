// /share: the gh CLI owns credentials; the share path exports the HTML
// transcript, verifies gh is installed and logged in, and uploads as a
// secret gist. Tests drive a fake gh through PATH so the whole spawn chain
// runs end to end.

import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { getSessionsDir } from "../src/session.js";
import { shareSessionViaGist } from "@codepilot/session-store/sessionShare.js";
import { formatSessionHeaderLine } from "@codepilot/session-store/format.js";

function writeSessionFixture(id: string, text: string): void {
  mkdirSync(getSessionsDir(), { recursive: true });
  const lines = [
    formatSessionHeaderLine(),
    JSON.stringify({
      type: "message",
      id: "m0",
      role: "user",
      ts: 1700000000000,
      content: [{ type: "text", text }],
    }),
    JSON.stringify({
      type: "message",
      id: "m1",
      role: "assistant",
      ts: 1700000001000,
      content: [{ type: "text", text: "done" }],
    }),
  ];
  writeFileSync(join(getSessionsDir(), `${id}.jsonl`), `${lines.join("\n")}\n`, "utf-8");
}

function writeFakeGh(binDir: string, gistScript: string, authExit = 0): void {
  mkdirSync(binDir, { recursive: true });
  // The spawn-time PATH carries only binDir so the real gh can never leak in;
  // the script restores system paths for its own utilities (cp, sleep).
  const script = `#!/bin/sh
PATH=/usr/bin:/bin; export PATH
sub="$1"; shift
if [ "$sub" = "auth" ]; then exit ${authExit}; fi
if [ "$sub" = "gist" ]; then
${gistScript}
fi
exit 3
`;
  writeFileSync(join(binDir, "gh"), script, "utf-8");
  chmodSync(join(binDir, "gh"), 0o755);
}

const isWin = process.platform === "win32";
// Windows cannot execute an extensionless `gh` shell script through CreateProcess.
const itGh = isWin ? it.skip : it;

function envFor(binDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { PATH: binDir, ...extra };
}

describe("shareSessionViaGist", () => {
  it("reports gh-missing when no gh binary is on PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-nogh-"));
    writeSessionFixture("share-nogh", "hello");
    const result = await shareSessionViaGist("share-nogh", {
      env: envFor(dir),
    });
    expect(result).toMatchObject({ ok: false, reason: "gh-missing" });
  });

  itGh("reports gh-not-authed when gh auth status fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-noauth-"));
    writeFakeGh(dir, "exit 0", 1);
    writeSessionFixture("share-noauth", "hello");
    const result = await shareSessionViaGist("share-noauth", {
      env: envFor(dir),
    });
    expect(result).toMatchObject({ ok: false, reason: "gh-not-authed" });
  });

  itGh("uploads the html transcript as a secret gist and parses the url", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-ok-"));
    const capture = join(dir, "captured.html");
    writeFakeGh(
      dir,
      `
while [ $# -gt 1 ]; do shift; done
cp "$1" "${capture}"
echo "https://gist.github.com/user/abc123def456"
exit 0
`,
    );
    writeSessionFixture("share-ok", "the secret transcript body");
    const result = await shareSessionViaGist("share-ok", { env: envFor(dir) });
    expect(result).toMatchObject({
      ok: true,
      gistUrl: "https://gist.github.com/user/abc123def456",
      gistId: "abc123def456",
    });
    // The uploaded bytes are the self-contained html export of the branch.
    const uploaded = readFileSync(capture, "utf-8");
    expect(uploaded).toContain("<!DOCTYPE html>");
    expect(uploaded).toContain("the secret transcript body");
  });

  itGh("passes --public=false so the gist stays secret", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-secret-"));
    const capture = join(dir, "args.txt");
    writeFakeGh(
      dir,
      `
printf '%s\\n' "$@" > "${capture}"
echo "https://gist.github.com/user/ff00ff00"
exit 0
`,
    );
    writeSessionFixture("share-secret", "x");
    const result = await shareSessionViaGist("share-secret", {
      env: envFor(dir),
    });
    expect(result).toMatchObject({ ok: true });
    expect(readFileSync(capture, "utf-8")).toContain("--public=false");
  });

  itGh("reports upload-failed with gh stderr when gist creation fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-fail-"));
    writeFakeGh(
      dir,
      `
echo "API rate limit exceeded" >&2
exit 1
`,
    );
    writeSessionFixture("share-fail", "x");
    const result = await shareSessionViaGist("share-fail", {
      env: envFor(dir),
    });
    expect(result).toMatchObject({ ok: false, reason: "upload-failed" });
    if (!result.ok) expect(result.detail).toContain("rate limit");
  });

  itGh("reports upload-failed when gh prints unexpected output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-garbage-"));
    writeFakeGh(
      dir,
      `
echo "not a url at all"
exit 0
`,
    );
    writeSessionFixture("share-garbage", "x");
    const result = await shareSessionViaGist("share-garbage", {
      env: envFor(dir),
    });
    expect(result).toMatchObject({ ok: false, reason: "upload-failed" });
  });

  itGh("cancelling kills the upload and reports aborted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-abort-"));
    writeFakeGh(
      dir,
      `
sleep 10
echo "https://gist.github.com/user/never"
exit 0
`,
    );
    writeSessionFixture("share-abort", "x");
    const controller = new AbortController();
    const pending = shareSessionViaGist("share-abort", {
      env: envFor(dir),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const result = await pending;
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("a pre-aborted signal never invokes gh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-preaborted-"));
    const capture = join(dir, "captured.html");
    writeFakeGh(
      dir,
      `
while [ $# -gt 1 ]; do shift; done
cp "$1" "${capture}"
echo "https://gist.github.com/user/abc"
exit 0
`,
    );
    writeSessionFixture("share-preaborted", "x");
    const controller = new AbortController();
    controller.abort();
    const result = await shareSessionViaGist("share-preaborted", {
      env: envFor(dir),
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false, reason: "aborted" });
    expect(existsSync(capture)).toBe(false);
  });
});

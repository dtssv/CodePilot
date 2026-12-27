/**
 * Session sharing through a private GitHub gist. The HTML transcript export
 * is a self-contained page, so a secret gist carries the whole share: anyone
 * with the link can download and open the transcript, and the gist stays off
 * search and profile listings. The gh CLI owns every credential concern —
 * the share path never handles tokens itself.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportSession } from "./sessionIo.js";

type ShareFailureReason = "gh-missing" | "gh-not-authed" | "export-failed" | "upload-failed" | "aborted";

type ShareResult = { ok: true; gistUrl: string; gistId: string } | { ok: false; reason: ShareFailureReason; detail: string };

interface ShareOptions {
  /** Cancels the upload; the gh child process is killed. */
  signal?: AbortSignal | undefined;
  /** Environment for the gh child processes. Tests point PATH at a fake gh. */
  env?: NodeJS.ProcessEnv | undefined;
}

function fail(reason: ShareFailureReason, detail: string): ShareResult {
  return { ok: false, reason, detail };
}

function ghAuthStatus(env?: NodeJS.ProcessEnv): "ok" | "missing" | "not-authed" {
  try {
    const probe = spawnSync("gh", ["auth", "status"], {
      encoding: "utf-8",
      env,
    });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return probe.status === 0 ? "ok" : "not-authed";
  } catch {
    return "missing";
  }
}

/** Export the session branch as HTML and upload it as a secret gist. */
export async function shareSessionViaGist(sessionId: string, opts: ShareOptions = {}): Promise<ShareResult> {
  if (opts.signal?.aborted) return fail("aborted", "Share cancelled before it started");

  const auth = ghAuthStatus(opts.env);
  if (auth === "missing") {
    return fail("gh-missing", "GitHub CLI (gh) is not installed — install it from https://cli.github.com");
  }
  if (auth === "not-authed") {
    return fail("gh-not-authed", "GitHub CLI is not logged in — run 'gh auth login' first");
  }

  let html: string;
  try {
    html = await exportSession(sessionId, "html");
  } catch (err: unknown) {
    return fail("export-failed", err instanceof Error ? err.message : String(err));
  }

  const tempDir = await mkdtemp(join(tmpdir(), "codepilot-share-"));
  try {
    const file = join(tempDir, `codepilot-session-${sessionId.slice(0, 8)}.html`);
    await writeFile(file, html, "utf-8");
    return await createGist(file, opts);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function createGist(file: string, opts: ShareOptions): Promise<ShareResult> {
  return new Promise((resolve) => {
    const proc = spawn("gh", ["gist", "create", "--public=false", file], {
      env: opts.env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: ShareResult) => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      proc.kill();
      finish(fail("aborted", "Share cancelled"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    proc.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    // A failed spawn emits 'error' and may never emit 'close'.
    proc.on("error", (err) => finish(fail("upload-failed", err.message)));
    proc.on("close", (code) => {
      if (opts.signal?.aborted) return finish(fail("aborted", "Share cancelled"));
      if (code !== 0) {
        return finish(fail("upload-failed", stderr.trim() || `gh gist create exited with code ${code}`));
      }
      const gistUrl = stdout.trim().split(/\r?\n/)[0] ?? "";
      const gistId = gistUrl.split("/").pop() ?? "";
      if (!gistId || !/^https:\/\/gist\.github\.com\//.test(gistUrl)) {
        return finish(fail("upload-failed", `Unexpected gh output: ${stdout.trim() || "(empty)"}`));
      }
      finish({ ok: true, gistUrl, gistId });
    });
  });
}

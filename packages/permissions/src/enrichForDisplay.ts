// Display enrichment of permission requests: the approval card shows the user
// what a write/patch/job-control call actually does, computed against live
// disk before any approval. Pure presentation logic — it never feeds back
// into the decision, and the sensitive-read floor applies so the card cannot
// become a read oracle for protected files.

import type { PermissionRequest } from "@codepilot/contracts/permissions.js";
import { sensitivePathHit } from "@codepilot/sandbox/sandbox.js";

/** Tool-owned display helpers the enricher needs. Implemented in tools/ and
 * injected by the composition layer — permissions must not reach into tool
 * modules (the dependency direction is tools -> permissions, never the reverse). */
interface DisplayEnrichmentDeps {
  pathsFromApplyPatch(patch: string): string[];
  applyEditsOnOriginal(
    original: string,
    edits: Array<{
      search: string;
      replace: string;
      global_replace?: boolean | undefined;
      regex?: boolean | undefined;
    }>,
  ): {
    ok: boolean;
    message: string;
    strategy: string;
    occurrences: number;
    applied: { strategy: string; occurrences: number }[];
    result?: string | undefined;
  };
  attachJobCommandForDisplay(cwd: string, input: unknown): Promise<unknown>;
  stripUtf8Bom(text: string): { text: string; hadBom: boolean };
  previewTextDiff(path: string, before: string, after: string): string;
}

let displayDeps: DisplayEnrichmentDeps | null = null;

/** Composition wiring: called once with the tool-owned implementations. */
export function setDisplayEnrichmentDeps(deps: DisplayEnrichmentDeps): void {
  displayDeps = deps;
}

/**
 * Enrich a permission request so the UI can show actionable context.
 * Mutates `req` in place; safe no-op on failure.
 *
 * - job tools: resolve `job_id` → command
 * - apply_patch: file list (+ keep patch body)
 * - edit_file / write_file: live-disk before/after preview on `req.preview`
 *   (a computed diff attached before the permission prompt)
 */
export async function enrichPermissionRequestForDisplay(req: PermissionRequest, cwd: string): Promise<void> {
  if (!req.input || typeof req.input !== "object") return;
  const o = req.input as Record<string, unknown>;

  // apply_patch: show file list instead of the raw multi-KB patch blob.
  if (req.toolName === "apply_patch" && typeof o.patch === "string") {
    if (!displayDeps) return;
    const files = displayDeps.pathsFromApplyPatch(o.patch);
    req.input = {
      files,
      patch: o.patch,
    };
    if (files.length > 0) {
      req.reason = `Apply patch to ${files.length} file(s):\n${files.map((p) => `  ${p}`).join("\n")}`;
    }
    // Patch body is already a diff; surface a truncated form as preview.
    const body = o.patch;
    req.preview = body.length > 6_000 ? `${body.slice(0, 6_000)}\n… [patch truncated for approval]` : body;
    return;
  }

  if (req.toolName === "edit_file") {
    await enrichEditPreview(req, cwd, o);
    return;
  }
  if (req.toolName === "write_file") {
    await enrichWritePreview(req, cwd, o);
    return;
  }

  if (req.toolName !== "bash_kill" && req.toolName !== "write_stdin" && req.toolName !== "bash_output") {
    return;
  }
  if (typeof o.job_id !== "string" || !o.job_id) return;
  if (!displayDeps) return;
  const enriched = (await displayDeps.attachJobCommandForDisplay(cwd, o)) as Record<string, unknown>;
  const command = typeof enriched.command === "string" ? enriched.command : undefined;
  const status = typeof enriched.status === "string" ? enriched.status : undefined;
  if (!command) {
    req.reason = `${req.reason} (unknown job ${o.job_id})`;
    return;
  }
  req.input = enriched;
  const statusBit = status ? ` (${status})` : "";
  if (req.toolName === "bash_kill") {
    req.reason = `Stop background job ${o.job_id}${statusBit}: ${command}`;
  } else if (req.toolName === "write_stdin") {
    req.reason = `Send stdin to background job ${o.job_id}${statusBit}: ${command}`;
  } else {
    req.reason = `Read output of background job ${o.job_id}${statusBit}: ${command}`;
  }
}

/** Compute live-disk edit preview for the approval card (best-effort). */
async function enrichEditPreview(req: PermissionRequest, cwd: string, o: Record<string, unknown>): Promise<void> {
  const rel = typeof o.path === "string" ? o.path : typeof o.file_path === "string" ? o.file_path : null;
  if (!rel) return;
  const { readFile } = await import("node:fs/promises");
  const { resolve: resolvePath } = await import("node:path");
  if (!displayDeps) return;
  const { applyEditsOnOriginal, stripUtf8Bom, previewTextDiff } = displayDeps;
  const abs = resolvePath(cwd, rel);
  // The approval card shows this preview to the user (and, on remote/IDE
  // clients, sends it over RPC) before any approval — apply the same
  // sensitive-read floor as the read tools or a write request would leak
  // credential file contents into the card.
  const sensitive = sensitivePathHit(abs, "read", cwd);
  if (sensitive) {
    req.preview = `Preview withheld: ${rel} is under a protected path (${sensitive}).`;
    return;
  }
  let raw: string;
  try {
    raw = await readFile(abs, "utf-8");
  } catch (err) {
    req.preview = `Cannot preview ${rel}: ${(err as Error).message}`;
    return;
  }
  const { text: original } = stripUtf8Bom(raw);
  const edits =
    Array.isArray(o.edits) && o.edits.length > 0
      ? (
          o.edits as Array<{
            search: string;
            replace: string;
            global_replace?: boolean | undefined;
            regex?: boolean | undefined;
          }>
        ).map((e) => ({
          search: typeof e.search === "string" ? e.search : "",
          replace: typeof e.replace === "string" ? e.replace : "",
          global_replace: e.global_replace === true,
          regex: e.regex === true,
        }))
      : [
          {
            search: typeof o.search === "string" ? o.search : "",
            replace: typeof o.replace === "string" ? o.replace : "",
            global_replace: o.global_replace === true,
            regex: o.regex === true,
          },
        ];
  if (edits.some((e) => e.search.length === 0)) {
    req.preview = `Cannot preview: empty search`;
    return;
  }
  const batch = applyEditsOnOriginal(original, edits);
  if (!batch.ok || batch.result === undefined) {
    req.preview = `Would fail on live disk (${batch.strategy}): ${batch.message}\n` + `(path: ${rel})`;
    return;
  }
  req.preview = previewTextDiff(rel, original, batch.result);
}

/** Preview write_file against the live file (overwrite) or as a create. */
async function enrichWritePreview(req: PermissionRequest, cwd: string, o: Record<string, unknown>): Promise<void> {
  const rel = typeof o.path === "string" ? o.path : null;
  const content = typeof o.content === "string" ? o.content : null;
  if (!rel || content === null) return;
  if (o.append === true) {
    req.preview = `append → ${rel}\n${content.length > 4_000 ? `${content.slice(0, 4_000)}\n…` : content}`;
    return;
  }
  const { readFile } = await import("node:fs/promises");
  const { resolve: resolvePath } = await import("node:path");
  if (!displayDeps) return;
  const { previewTextDiff } = displayDeps;
  const abs = resolvePath(cwd, rel);
  // Same sensitive-read floor as enrichEditPreview: the approval card must not
  // become a read oracle for protected files.
  const sensitive = sensitivePathHit(abs, "read", cwd);
  if (sensitive) {
    req.preview = `Preview withheld: ${rel} is under a protected path (${sensitive}).`;
    return;
  }
  let prev: string | null = null;
  try {
    prev = await readFile(abs, "utf-8");
  } catch {
    prev = null;
  }
  if (prev === null) {
    const body = content.length > 4_000 ? `${content.slice(0, 4_000)}\n…` : content;
    req.preview = `create ${rel}\n${body}`;
    return;
  }
  req.preview = previewTextDiff(rel, prev, content);
}

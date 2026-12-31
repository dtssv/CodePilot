// Where a call may read and write.

import { isInsideWorkingSet } from "@codepilot/sandbox/sandbox.js";
import { extractWritePaths, isSandboxEscalation } from "../bashRules.js";
import { bashReadPaths } from "../bashView.js";
import { ask, deny, type PolicyFacts, type StepVerdict } from "./request.js";

const READ_BOUNDARY_TOOLS = new Set(["read_file", "grep", "glob", "ls", "read_image", "lsp_navigate", "diagnostics"]);

function harnessCwd(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const cwd = (input as Record<string, unknown>).cwd;
  return typeof cwd === "string" && cwd.trim().length > 0 ? cwd : undefined;
}

export function workspaceBoundaryStep({ req, roots, primary, view, writes }: PolicyFacts): StepVerdict | undefined {
  const { tool, input, cwd } = req;
  const boundary = req.workspaceBoundary ?? "ask";
  const boundaryRead = req.workspaceBoundaryRead ?? "allow";
  const outside = (p: string): boolean => !isInsideWorkingSet(p, cwd, roots);
  const harnessTarget = tool.name === "harness_bridge" ? harnessCwd(input) : undefined;
  // An explicit one-command escalation is already adjudicated by the hard
  // escalation floor later in the matrix (and a session escalation grant has
  // its own human approval); let that path own the ask instead of duplicating
  // the boundary prompt. Hard boundary deny modes above still win first.
  const escalatedBash = tool.name === "bash" && isSandboxEscalation(input);

  // Every explicit read target this call may touch. File read tools use their
  // canonical path; shell calls use inferred directories plus anchored path
  // operands; harness_bridge contributes its working directory.
  const readTargets: string[] = [];
  if (tool.permission === "read" && READ_BOUNDARY_TOOLS.has(tool.name)) {
    if (primary) readTargets.push(primary);
  } else if (tool.permission === "read" && primary) {
    // Third-party/plugin read tools with a path-shaped primary argument keep
    // the deny-read-write floor even when they are not in the built-in list.
    readTargets.push(primary);
  }
  if (view) readTargets.push(...bashReadPaths(view));
  if (harnessTarget) readTargets.push(harnessTarget);

  if (boundary !== "ask") {
    const targets = view ? writes : tool.permission === "write" ? extractWritePaths(tool.name, input) : [];
    for (const p of targets) {
      if (outside(p)) {
        return deny(`write outside the workspace boundary (${boundary}): ${p}`, {
          kind: "workspace-boundary",
          detail: boundary,
          subject: p,
        });
      }
    }
    if (harnessTarget && outside(harnessTarget)) {
      return deny(`write outside the workspace boundary (${boundary}): ${harnessTarget}`, {
        kind: "workspace-boundary",
        detail: boundary,
        subject: harnessTarget,
      });
    }
    if (boundary === "deny-read-write") {
      for (const target of readTargets) {
        if (outside(target)) {
          return deny(`read outside the workspace boundary (deny-read-write): ${target}`, {
            kind: "workspace-boundary",
            detail: "deny-read-write",
            subject: target,
          });
        }
      }
    }
  }
  if (boundaryRead === "ask" && boundary !== "deny-read-write" && !escalatedBash) {
    for (const target of readTargets) {
      if (outside(target)) {
        return ask("read outside the workspace boundary", {
          kind: "workspace-boundary",
          detail: "read-ask",
          subject: target,
        });
      }
    }
  }

  // Out-of-sandbox writes always ask so the user can grant the folder before
  // the tool-layer path guard rejects it. Paths already inside the working set
  // are exempt.
  if (req.sandboxExpandFor) {
    for (const p of writes) {
      if (!outside(p)) continue;
      if (req.sandboxExpandFor(p)) {
        return ask("write target is outside the sandbox", {
          kind: "sandbox-expand",
          subject: p,
        });
      }
    }
  }
  // Without an enforced OS jail to contain them, shell writes outside the
  // working set need an explicit approval even under yolo/allow rules. When a
  // real OS jail is active its writable roots remain the enforcement point,
  // preserving the sandbox-denial/escalation flow.
  if (view && boundary === "ask" && req.sandboxOsEnforced !== true && !escalatedBash) {
    for (const p of writes) {
      if (outside(p)) {
        return ask("write outside the workspace boundary", {
          kind: "workspace-boundary",
          detail: "write-ask",
          subject: p,
        });
      }
    }
  }
  return undefined;
}

/** Overwriting a file nobody in the loop has read asks first for third-party
 * write tools and index-based notebook edits, which have no full-file
 * live-disk content check. Built-in file editors validate against live disk
 * (and write_file checks stale prior reads), so they need no unread prompt. */
export function readBeforeWriteStep({ req, mode, view, writes }: PolicyFacts): StepVerdict | undefined {
  const { tool } = req;
  if (req.unreadWriteTarget && tool.permission === "write" && !view) {
    const builtinSource = tool.source === undefined || tool.source === "builtin";
    if (builtinSource && (tool.name === "write_file" || tool.name === "edit_file" || tool.name === "apply_patch")) {
      return undefined;
    }
    const liveDiskValidated = builtinSource && tool.name === "notebook_edit";
    const unattendedMode = mode === "auto-edit" || mode === "yolo";
    for (const p of writes) {
      const unread = req.unreadWriteTarget(p);
      if (!unread) continue;
      // Notebook cell-index edits require a prior read at execution time; in
      // unattended modes let that tool-level guard report the unread state
      // unless compaction evicted the observation (which keeps the prompt).
      if (unattendedMode && liveDiskValidated && unread !== "evicted") continue;
      return ask("write target has not been read this session", {
        kind: "read-before-write",
        detail: unread === "evicted" ? "compaction-evicted-write-target" : "unread-write-target",
        subject: p,
      });
    }
  }
  return undefined;
}

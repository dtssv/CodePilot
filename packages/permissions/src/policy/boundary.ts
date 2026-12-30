// Where a call may read and write.

import { isAbsolute, resolve } from "node:path";
import { isInsideWorkingSet } from "@codepilot/sandbox/sandbox.js";
import { extractWritePaths } from "../bashRules.js";
import { ask, deny, type PolicyFacts, type StepVerdict } from "./request.js";

const READ_BOUNDARY_TOOLS = new Set(["read_file", "grep", "glob", "ls", "read_image"]);

export function workspaceBoundaryStep({ req, roots, primary, view, writes }: PolicyFacts): StepVerdict | undefined {
  const { tool, input, cwd } = req;
  const boundary = req.workspaceBoundary ?? "ask";
  const boundaryRead = req.workspaceBoundaryRead ?? "ask";

  if (boundary !== "ask") {
    const outside = (p: string): boolean => {
      const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
      return !isInsideWorkingSet(abs, cwd, roots);
    };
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
    if (boundary === "deny-read-write" && tool.permission === "read" && primary && outside(primary)) {
      return deny(`read outside the workspace boundary (deny-read-write): ${primary}`, {
        kind: "workspace-boundary",
        detail: "deny-read-write",
        subject: primary,
      });
    }
  }
  if (
    boundaryRead === "ask" &&
    boundary !== "deny-read-write" &&
    tool.permission === "read" &&
    READ_BOUNDARY_TOOLS.has(tool.name) &&
    primary &&
    !isInsideWorkingSet(primary, cwd, roots)
  ) {
    return ask("read outside the workspace boundary", {
      kind: "workspace-boundary",
      detail: "read-ask",
      subject: primary,
    });
  }

  // Out-of-sandbox writes always ask so the user can grant the folder before
  // the tool-layer path guard rejects it. Paths already inside the working set
  // are exempt.
  if (req.sandboxExpandFor) {
    for (const p of writes) {
      const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
      if (isInsideWorkingSet(abs, cwd, roots)) continue;
      if (req.sandboxExpandFor(p)) {
        return ask("write target is outside the sandbox", {
          kind: "sandbox-expand",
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

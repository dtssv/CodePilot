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

/** Overwriting a file nobody in the loop has read asks first. The built-in
 * file tools validate live disk content themselves and return read-first
 * feedback, so unattended modes need no prompt for them; third-party write
 * tools carry no such guarantee. */
export function readBeforeWriteStep({ req, mode, view, writes }: PolicyFacts): StepVerdict | undefined {
  const { tool } = req;
  if (req.unreadWriteTarget && tool.permission === "write" && !view) {
    const liveDiskValidated =
      (tool.source === undefined || tool.source === "builtin") &&
      (tool.name === "write_file" || tool.name === "edit_file" || tool.name === "apply_patch" || tool.name === "notebook_edit");
    const unattendedMode = mode === "auto-edit" || mode === "yolo";
    for (const p of writes) {
      const unread = req.unreadWriteTarget(p);
      if (!unread) continue;
      // Never-observed built-in file writes can safely fall through in
      // unattended modes because their execution-time guards validate live
      // disk. A compaction eviction is different: the tool guard may still
      // carry a byte-level observation even though the model no longer does,
      // so that case keeps the human prompt.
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

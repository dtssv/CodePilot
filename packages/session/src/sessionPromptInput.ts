import type { PromptMutationsSlice, PromptCapabilitiesSlice, PromptOperationsSlice, PromptSessionSlice } from "./promptGroups.js";
// Direct-input preparation: prompt hooks, MCP/resource expansion, mentioned
// roots, image/file materialization, capability warnings, and query-time recall.

import type { ImageAttachment, PromptFile, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { resolveSessionMcpReferences } from "./mcp/sessionBind.js";
import { extractDeliveryRootsFromText } from "@codepilot/platform/deliveryRoots.js";
import { resolveImageMentions } from "@codepilot/workspace/imageMentions.js";
import { materializeUploads } from "@codepilot/workspace/promptFiles.js";
import type { PromptOptions } from "./sessionPromptTypes.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

export type DirectInputPreparation =
  | {
      kind: "ready";
      effectivePrompt: string;
      attachedImages: ImageAttachment[];
      savedUploads: SavedUpload[];
    }
  | { kind: "completed" };

export async function prepareDirectInput(
  pMut: PromptMutationsSlice,
  pCaps: PromptCapabilitiesSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  text: string,
  images: ImageAttachment[] | undefined,
  files: PromptFile[] | undefined,
  opts: PromptOptions | undefined,
  userEventId: string,
): Promise<DirectInputPreparation> {
  const resume = opts?.resume === true;
  const systemContinue = opts?.systemContinue?.trim() ? opts.systemContinue : undefined;
  const inboxItemId = opts?.inboxItemId;

  // Run UserPromptSubmit hooks. A blocking hook stops the prompt; a
  // rewriting hook replaces the text (first hook wins).
  const preparedInput = opts?.prepared === true;
  const promptHook =
    resume || preparedInput || systemContinue
      ? { action: "allow" as const, warnings: [] as string[] }
      : await pOps.hooks.runUserPromptSubmit(text).catch(
          (): {
            action: "allow";
            rewrittenPrompt?: string | undefined;
            warnings: string[];
          } => ({
            action: "allow",
            warnings: ["UserPromptSubmit hook threw; ignored"],
          }),
        );
  if (promptHook.action === "block") {
    opts?.markInputConsumed?.();
    const ev: Event = withRecoveryHint({
      type: "error",
      message: `prompt blocked by UserPromptSubmit hook: ${promptHook.reason ?? "(no reason)"}`,
      recoverable: true,
    });
    pMut.appendEvent(ev);
    await pCtx.persistEvent(ev);
    pCtx.notify(ev);
    return { kind: "completed" };
  }
  // On resume there is no fresh user input: skip @mcp resolution,
  // delivery-root extraction, image mentions and uploads — they all act on
  // a NEW prompt. `effectivePrompt` stays the recovered last prompt (used
  // only as the compaction fallback), `attachedImages`/`savedUploads` empty.
  let effectivePrompt = systemContinue ? "" : resume || preparedInput ? text : (promptHook.rewrittenPrompt ?? text);
  let attachedImages: ImageAttachment[] = [];
  let savedUploads: SavedUpload[] = [];

  // Show the user's bubble the instant the prompt is accepted — BEFORE the
  // per-turn preprocessing (@mcp resolution, image mentions, uploads, and the
  // query-time memory recall, which calls the small model over the network).
  // Those steps run before the real user event is appended below, so without
  // this the bubble only appears once they finish, right as the model starts
  // replying. We NOTIFY a placeholder now (never persist it — the JSONL is
  // append-only with no by-id dedup, so persisting here then again below
  // would replay as two bubbles). The authoritative event is appended once,
  // after preprocessing, reusing this same id so the live UI upserts the one
  // bubble in place (web reducer matches by message id).
  if (!resume && !systemContinue) {
    pCtx.notify({
      type: "message",
      id: userEventId,
      role: "user",
      content: [{ type: "text", text }],
      ts: Date.now(),
      ...(images && images.length > 0 ? { images } : {}),
      ...(opts?.displayAs ? { displayAs: opts.displayAs } : {}),
    });
  }

  // Wait for background MCP even on resume so meta-tool list / calls see
  // a live registry (skipping left "No MCP tools are available.").
  await pOps.mcpReady.catch(() => null);

  if (!resume && !systemContinue && preparedInput) {
    attachedImages = [...(images ?? [])];
    savedUploads = opts?.preparedFiles ?? [];
  } else if (!resume && !systemContinue) {
    // Resolve `@mcp:<server>/<uri>` references into inline resource content.
    // This lets users paste MCP resource URIs into their prompt to inject
    // server-side context (e.g. `@mcp:github/repos/foo/bar`).
    effectivePrompt = await resolveSessionMcpReferences(pOps.mcp, effectivePrompt);

    // Path-like tokens in the user prompt are *candidates* only. Never merge
    // into deliveryRoots or widen the OS jail until the host explicitly allows
    // (grantSandboxForMentionedRoots asks even under yolo — prose ≠ tool yolo).
    const mentionedRoots = extractDeliveryRootsFromText(effectivePrompt, pCtx.cwd);
    if (mentionedRoots.length > 0) {
      await pCaps.grantSandboxForMentionedRoots(mentionedRoots).catch(() => undefined);
      // Delivery/sandbox notes only — keep cached static+stable intact.
      await pOps.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
    }

    const mentioned = await resolveImageMentions(effectivePrompt, pCtx.cwd);
    if (mentioned.failures.length > 0) {
      const ev: Event = withRecoveryHint({
        type: "error",
        message: `could not attach image: ${mentioned.failures.join("; ")}`,
        recoverable: true,
      });
      pMut.appendEvent(ev);
      await pCtx.persistEvent(ev);
      pCtx.notify(ev);
    }
    attachedImages = [...(images ?? []), ...mentioned.images];

    // Uploads are written to disk and listed on the message event. The
    // attachment note is injected only when building the provider prompt
    // (see agent-messages) so the user's bubble stays clean.
    if (opts?.preparedFiles !== undefined) {
      savedUploads = opts.preparedFiles;
    }
    if (files?.length && opts?.preparedFiles === undefined) {
      try {
        savedUploads = await materializeUploads(pCtx.cwd, files);
      } catch (err) {
        // Bounded preparation retry: the admission-time attempt already marked
        // the durable item, so a second failure is permanent for this input.
        // Consuming it is the durability-first analog of rejecting a
        // prompt whose preparation fails — the transcript error is the durable
        // record — instead of letting a poisoned item starve the FIFO behind it.
        const retriedBefore = inboxItemId !== undefined && pCtx.inbox.findClaimedFollowUp(inboxItemId)?.preparationFailed === true;
        if (retriedBefore) {
          opts?.markInputConsumed?.();
        } else {
          opts?.markPreparationFailed?.();
        }
        const ev: Event = withRecoveryHint({
          type: "error",
          message:
            `could not save attached file: ${err instanceof Error ? err.message : String(err)}` +
            (retriedBefore ? " (input dropped after repeated preparation failure)" : " (will retry once)"),
          recoverable: true,
        });
        pMut.appendEvent(ev);
        await pCtx.persistEvent(ev);
        pCtx.notify(ev);
        return { kind: "completed" };
      }
    }
    if (!effectivePrompt.trim() && savedUploads.length > 0) {
      effectivePrompt = savedUploads.length === 1 ? `Please look at the attached file (${savedUploads[0]!.name}).` : "Please look at the attached files.";
    }
  } // end preprocessing (skipped on resume)

  // Query-time progressive recall still applies to prepared input: it is a
  // new user turn even though hooks/uploads were already applied. Fail-soft.
  if (!resume && !systemContinue) {
    pMut.setPendingRelevantMemories(await pOps.recallRelevantMemories(effectivePrompt).catch(() => null));
    await pOps.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
  }
  return { kind: "ready", effectivePrompt, attachedImages, savedUploads };
}

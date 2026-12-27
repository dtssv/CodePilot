import type { ImageAttachment, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { PromptDelivery } from "@codepilot/contracts/session.js";

export type { PromptDelivery } from "@codepilot/contracts/session.js";

export type PromptAdmission = "started" | "queued" | "steered" | "rejected";

export type PromptOptions = {
  resume?: boolean | undefined;
  inboxItemId?: string | undefined;
  markInputConsumed?: (() => void) | undefined;
  delivery?: PromptDelivery | undefined;
  /** Internal transfer path: the durable claim already exists (send queued follow-up now). */
  existingInboxClaimId?: string | undefined;
  /** Internal prepared-input path: hooks/MCP/mentions/uploads were already applied. */
  prepared?: boolean | undefined;
  preparedFiles?: SavedUpload[] | undefined;
  /** Execution-time preparation failed transiently; the caller marks the
   * durable item so the retry budget is bounded across restarts. */
  markPreparationFailed?: (() => void) | undefined;
  /** Internal engine wake: provider-only continue input, never admitted as a
   * user message. Used for durable background-completion notices. */
  systemContinue?: string | undefined;
  /** User-typed form when the admitted text is an expansion of it — persisted
   * on the user event so transcripts render the command, not the expansion. */
  displayAs?: string | undefined;
  onAccepted?: ((result: PromptAdmission) => void) | undefined;
};

export type InputPreparation =
  | {
      kind: "ready";
      text: string;
      images?: ImageAttachment[] | undefined;
      savedFiles: SavedUpload[];
    }
  | { kind: "rejected" }
  | { kind: "failed" };

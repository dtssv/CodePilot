import { createContext } from "react";

import type { SubagentNav } from "./types.js";

export const SubagentContext = createContext<SubagentNav | undefined>(undefined);
export const OpenPathContext = createContext<((path: string, line?: number) => void) | undefined>(undefined);
/** Open a host native diff for an edit/write tool call (IDE embedded only). */
export const OpenDiffContext = createContext<((toolCallId: string) => void) | undefined>(undefined);
export const InsertCodeContext = createContext<((text: string) => boolean) | undefined>(undefined);
/** Fork the session so its copy ends right before a given user message —
 * absent in hosts that cannot fork (embedded read-only views), in which case
 * user messages render no fork affordance. */
/** Active in-conversation find query while the ⌘F bar is open — folded step
 * groups/items whose tool corpus matches force themselves open so the DOM
 * find pass can reach the hit. Undefined/empty means no search-driven
 * expansion; every fold then keeps its own state. */
export const TranscriptSearchContext = createContext<{ query: string; caseSensitive: boolean } | undefined>(undefined);
export const ForkUserMessageContext = createContext<((messageId: string) => void) | undefined>(undefined);
/** Fetch a workspace image's bytes for inline transcript previews.
 * Undefined when the host cannot read workspace files — cards then fall
 * back to their text form. */
export const MediaImageFetchContext = createContext<((path: string) => Promise<{ mediaType: string; base64: string } | null>) | undefined>(undefined);/** Prove a referenced path resolves to an existing workspace file. Undefined
 * when the host cannot resolve — path references then render as plain code
 * rather than as links that may lead nowhere. */
export const ResolvePathContext = createContext<((path: string) => Promise<{ exists: boolean; path: string; absolute: string } | null>) | undefined>(undefined);

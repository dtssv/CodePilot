import { createContext } from "react";

import type { SubagentNav } from "./types.js";

export const SubagentContext = createContext<SubagentNav | undefined>(undefined);
export const OpenPathContext = createContext<((path: string, line?: number) => void) | undefined>(undefined);
/** Open a host native diff for an edit/write tool call (IDE embedded only). */
export const OpenDiffContext = createContext<((toolCallId: string) => void) | undefined>(undefined);
export const InsertCodeContext = createContext<((text: string) => boolean) | undefined>(undefined);
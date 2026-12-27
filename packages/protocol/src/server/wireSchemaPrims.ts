/**
 * Shared wire-schema primitives barrel. The actual schemas live in
 * wireSchemaValues.ts (values/enums) and wireSchemaEvents.ts (event union);
 * this module preserves the original import surface used by domain schemas.
 */

import { SESSION_ID_PATTERN } from "@codepilot/contracts/session.js";
import type { Event, ProviderPreset } from "@codepilot/core";
import { ProviderPresetSchema as CoreProviderPresetSchema } from "@codepilot/providers/schemaModels.js";
import { z } from "zod";
import { EventSchema } from "./wireSchemaEvents.js";

export * from "./wireSchemaValues.js";

export const SessionId = z.string().regex(SESSION_ID_PATTERN, "invalid session id");

export const SessionIdSchema = SessionId;

export const zProviderPreset = CoreProviderPresetSchema as z.ZodType<ProviderPreset>;

/** Runtime event validation: the discriminated union of every event payload. */
export const zEvent: z.ZodType<Event> = EventSchema;

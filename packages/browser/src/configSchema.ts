// Zod schema for the browser config contract — lives beside the backend that
// consumes it, mirrored into core's strict config object so an unknown-key
// rejection covers typos in this high-risk surface's spelling too.

import { z } from "zod";

export const BrowserConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    backend: z.enum(["auto", "playwright", "desktop"]).optional(),
    headless: z.boolean().optional(),
    executablePath: z.string().min(1).optional(),
    profile: z.enum(["isolated", "persistent"]).optional(),
    allowLocal: z.boolean().optional(),
    allowedDomains: z.array(z.string().min(1)).optional(),
    blockedDomains: z.array(z.string().min(1)).optional(),
    evaluate: z.enum(["allow", "ask", "deny"]).optional(),
    // Forward proxy embedded in the daemon so a remote desktop's visible
    // browser egresses from the daemon network. Token holders already control
    // the daemon fully, so default-on costs no additional capability; set
    // false to harden the surface away.
    tunnel: z.boolean().optional(),
    openLinksIn: z.enum(["system", "browser"]).optional(),
    extensions: z.array(z.string().min(1)).optional(),
    maxFileBytes: z.number().int().positive().optional(),
  })
  .strict();

// artifact_create / artifact_update / artifact_list / artifact_delete:
// publish multi-file bundles (pages, reports, small apps) the user opens in
// a browser. The local daemon serves them from a stable URL; updates replace
// the whole bundle at the same id, so a link handed out keeps working while
// the content iterates. Separate concept from context-spill artifacts: these
// are user-facing publications, not compressed tool output.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";
import { ArtifactError, ArtifactStore, artifactViewPath, daemonBaseUrl } from "@codepilot/workspace/publishables.js";

async function urlFor(id: string): Promise<string> {
  const base = await daemonBaseUrl();
  const path = artifactViewPath(id);
  return base ? `${base}${path}` : path;
}

async function present(info: { id: string; title: string; entry: string; updatedAt: number }): Promise<string> {
  const url = await urlFor(info.id);
  const base = await daemonBaseUrl();
  const reach = base ? "open in a browser now" : "served once a `codepilot serve` daemon is running (none detected right now)";
  return `id ${info.id} — entry ${info.entry} — ${url} (${reach})`;
}

const createSchema = z.object({
  title: z.string().min(1).describe("Human-readable artifact title."),
  files: z.record(z.string(), z.string()).describe('UTF-8 file map keyed by relative path (e.g. "index.html", "assets/app.js").'),
  entry: z.string().optional().describe("Entry file path relative to the artifact root. Defaults to index.html, index.md, or the sole file."),
});

export const artifactCreateTool: ToolDef<typeof createSchema> = {
  name: "artifact_create",
  exposure: "deferred",
  description:
    "Publish a self-contained multi-file artifact (HTML page, report, small app) the user opens " +
    "in a browser. Served by the local daemon at a stable URL — anyone who can reach this machine's " +
    "daemon can open it. Bundle everything the page needs (inline or bundled assets); the artifact " +
    "root serves only what you publish. Iterate with artifact_update at the same URL. " +
    "Not for workspace files — this publishes copies.",
  inputSchema: createSchema,
  outputSchema: z
    .object({
      id: z.string(),
      title: z.string(),
      url: z.string().optional(),
    })
    .strict(),
  // Write tier: publishing creates world-visible content (to anyone reaching
  // the daemon), not just internal state.
  permission: "write",
  permissionDomain: { kind: "multi-target" },
  interrupt: { behavior: "block" },
  replay: "never",
  async execute(input, ctx) {
    try {
      const store = new ArtifactStore();
      const info = await store.create({
        title: input.title,
        files: input.files,
        ...(input.entry !== undefined ? { entry: input.entry } : {}),
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        cwd: ctx.cwd,
      });
      return {
        content: `Published "${info.title}" — ${await present(info)}`,
        structuredContent: {
          id: info.id,
          title: info.title,
          url: await urlFor(info.id),
        },
      };
    } catch (err) {
      return {
        content: err instanceof ArtifactError ? err.message : `artifact publish failed: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

const updateSchema = z.object({
  id: z.string().min(1).describe("Artifact id (art_...) to update."),
  title: z.string().optional().describe("Updated title — omit to keep the current one."),
  files: z.record(z.string(), z.string()).describe("Replacement UTF-8 file map keyed by relative path. Files absent here stop being served."),
  entry: z.string().optional().describe("Updated entry file path — omit to keep the current one when still present."),
});

export const artifactUpdateTool: ToolDef<typeof updateSchema> = {
  name: "artifact_update",
  exposure: "deferred",
  description:
    "Replace a published artifact's files at the same id and URL. The whole bundle is replaced " +
    "atomically — include every file the new version needs, not just changed ones.",
  inputSchema: updateSchema,
  outputSchema: z
    .object({
      id: z.string(),
      title: z.string(),
      url: z.string().optional(),
    })
    .strict(),
  permission: "write",
  permissionDomain: { kind: "multi-target" },
  interrupt: { behavior: "block" },
  replay: "never",
  async execute(input, _ctx) {
    try {
      const store = new ArtifactStore();
      const info = await store.update(input.id, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        files: input.files,
        ...(input.entry !== undefined ? { entry: input.entry } : {}),
      });
      return {
        content: `Updated "${info.title}" — ${await present(info)}`,
        structuredContent: {
          id: info.id,
          title: info.title,
          url: await urlFor(info.id),
        },
      };
    } catch (err) {
      return {
        content: err instanceof ArtifactError ? err.message : `artifact update failed: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

const listSchema = z.object({
  all_projects: z.boolean().optional().describe("List artifacts across all projects instead of only the current one."),
});

const listOutputSchema = z.object({
  artifacts: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      entry: z.string(),
      updatedAt: z.number(),
      url: z.string(),
    }),
  ),
});

export const artifactListTool: ToolDef<typeof listSchema> = {
  name: "artifact_list",
  exposure: "deferred",
  description: "List published artifacts — newest first — with ids, titles, entries, and URLs.",
  inputSchema: listSchema,
  outputSchema: listOutputSchema,
  permission: "read",
  permissionDomain: { kind: "content" },
  async execute(input, ctx) {
    const store = new ArtifactStore();
    const items = await store.list(input.all_projects ? {} : { cwd: ctx.cwd });
    if (items.length === 0) {
      return {
        content: input.all_projects ? "No artifacts published yet." : "No artifacts published from this project yet.",
        structuredContent: { artifacts: [] },
      };
    }
    const rows = await Promise.all(items.map(async (i) => ({ ...i, url: await urlFor(i.id) })));
    const lines = rows.map((i) => `- ${i.id} — "${i.title}" (entry ${i.entry}, updated ${new Date(i.updatedAt).toISOString()}) ${i.url}`);
    return {
      content: lines.join("\n"),
      structuredContent: {
        artifacts: rows.map((i) => ({
          id: i.id,
          title: i.title,
          entry: i.entry,
          updatedAt: i.updatedAt,
          url: i.url,
        })),
      },
    };
  },
};

const deleteSchema = z.object({
  id: z.string().min(1).describe("Artifact id (art_...) to delete."),
});

export const artifactDeleteTool: ToolDef<typeof deleteSchema> = {
  name: "artifact_delete",
  exposure: "deferred",
  description: "Delete a published artifact. Its URL stops serving immediately.",
  inputSchema: deleteSchema,
  permission: "write",
  permissionDomain: { kind: "content" },
  outputSchema: z
    .object({
      id: z.string(),
      deleted: z.boolean(),
    })
    .strict(),
  interrupt: { behavior: "block" },
  replay: "never",
  async execute(input) {
    try {
      const store = new ArtifactStore();
      await store.delete(input.id);
      return {
        content: `Deleted artifact ${input.id}.`,
        structuredContent: { id: input.id, deleted: true },
      };
    } catch (err) {
      return {
        content: err instanceof ArtifactError ? err.message : `artifact delete failed: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

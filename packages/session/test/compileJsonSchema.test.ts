// compileJsonSchema: the JSON-Schema→zod compiler behind MCP tool argument
// validation. Wrong compilation means the host accepts arguments the server
// rejects (or vice versa) — pin type/required/nesting semantics exactly.

import { describe, expect, it } from "vitest";
import { compileJsonSchema } from "@codepilot/session/mcp/sessionBind.js";

describe("compileJsonSchema", () => {
  it("compiles object properties with required/optional semantics", () => {
    const z = compileJsonSchema({
      type: "object",
      properties: {
        path: { type: "string" },
        depth: { type: "number" },
      },
      required: ["path"],
    });
    expect(z.safeParse({ path: "a" }).success).toBe(true);
    expect(z.safeParse({ path: "a", depth: 2 }).success).toBe(true);
    // Missing required key fails — the validator must not pass it through.
    expect(z.safeParse({ depth: 2 }).success).toBe(false);
    // Wrong primitive type fails.
    expect(z.safeParse({ path: 42 }).success).toBe(false);
  });

  it("compiles primitive types", () => {
    expect(compileJsonSchema({ type: "string" }).safeParse("x").success).toBe(true);
    expect(compileJsonSchema({ type: "number" }).safeParse(1.5).success).toBe(true);
    expect(compileJsonSchema({ type: "integer" }).safeParse(2).success).toBe(true);
    expect(compileJsonSchema({ type: "boolean" }).safeParse(false).success).toBe(true);
    expect(compileJsonSchema({ type: "string" }).safeParse(3).success).toBe(false);
  });

  it("recurses into nested objects and array items", () => {
    const z = compileJsonSchema({
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { inner: { type: "string" } },
          required: ["inner"],
        },
        list: { type: "array", items: { type: "number" } },
      },
      required: ["nested"],
    });
    expect(z.safeParse({ nested: { inner: "x" }, list: [1, 2] }).success).toBe(true);
    expect(z.safeParse({ nested: {} }).success).toBe(false);
    expect(z.safeParse({ nested: { inner: "x" }, list: ["nan"] }).success).toBe(false);
  });

  it("compiles enum constraints — including over a declared type", () => {
    const z = compileJsonSchema({ type: "string", enum: ["a", "b"] });
    expect(z.safeParse("a").success).toBe(true);
    // type+enum is an intersection: outside values must fail even though they
    // satisfy the bare type.
    expect(z.safeParse("c").success).toBe(false);
    const loose = compileJsonSchema({ enum: [1, "x"] });
    expect(loose.safeParse(1).success).toBe(true);
    expect(loose.safeParse(2).success).toBe(false);
  });

  it("unknown or absent type falls back to permissive any", () => {
    const z = compileJsonSchema({});
    expect(z.safeParse({ arbitrary: true }).success).toBe(true);
    expect(z.safeParse("anything").success).toBe(true);
  });
});

describe("resolveSessionMcpReferences", () => {
  it("passes prompts without @mcp: references through untouched", async () => {
    const { resolveSessionMcpReferences } = await import("@codepilot/session/mcp/sessionBind.js");
    expect(await resolveSessionMcpReferences(null, "plain prompt")).toBe("plain prompt");
    const mgr = { getClient: () => undefined } as never;
    expect(await resolveSessionMcpReferences(mgr, "no refs here")).toBe("no refs here");
  });

  it("resolves references and annotates the user-prompt boundary", async () => {
    const { resolveSessionMcpReferences } = await import("@codepilot/session/mcp/sessionBind.js");
    const mgr = {
      getClient: (server: string) =>
        server === "fs"
          ? {
              readResource: async () => ({ contents: [{ text: "file body" }] }),
            }
          : undefined,
    } as never;
    const out = await resolveSessionMcpReferences(mgr, "read @mcp:fs/file.txt please");
    expect(out).toContain("file body");
    expect(out).toContain("(user prompt)");
    expect(out).toContain("read @mcp:fs/file.txt please");
  });

  it("a throwing resolution layer leaves the prompt untouched (fail-soft)", async () => {
    const { resolveSessionMcpReferences } = await import("@codepilot/session/mcp/sessionBind.js");
    // getClient throwing synchronously makes the whole resolution reject —
    // the session prompt path must never fail because a reference lookup did.
    const mgr = {
      getClient: () => {
        throw new Error("manager corrupt");
      },
    } as never;
    expect(await resolveSessionMcpReferences(mgr, "read @mcp:fs/x")).toBe("read @mcp:fs/x");
  });

  it("degrades gracefully for unknown servers and read errors", async () => {
    const { resolveSessionMcpReferences } = await import("@codepilot/session/mcp/sessionBind.js");
    const mgr = {
      getClient: (server: string) =>
        server === "bad"
          ? {
              readResource: async () => {
                throw new Error("connection lost");
              },
            }
          : undefined,
    } as never;
    const out = await resolveSessionMcpReferences(mgr, "@mcp:ghost/x and @mcp:bad/y");
    expect(out).toContain("unknown server");
    expect(out).toContain("connection lost");
  });
});

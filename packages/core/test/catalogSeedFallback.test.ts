// Compiled-binary survival behavior: when the bundled catalog file is
// unreadable (the binary's virtual FS has no backing file), the loader must
// fall back to the inlined seed — an empty catalog is the bug this prevents.
import { describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    readFileSync: (path: unknown, ...args: unknown[]) => {
      if (typeof path === "string" && path.includes("catalog")) {
        throw new Error("ENOENT: simulated compiled-binary virtual FS");
      }
      return (orig.readFileSync as (...a: unknown[]) => unknown)(path, ...args);
    },
  };
});

describe("catalog loaders fall back to inlined seeds when files are unreadable", () => {
  it("connectors catalog survives without the bundled file", async () => {
    const { CONNECTOR_CATALOG } = await import("@codepilot/providers/connectors.js");
    expect(CONNECTOR_CATALOG.length).toBeGreaterThan(0);
    expect(CONNECTOR_CATALOG.every((c) => typeof c.id === "string" && c.id.length > 0)).toBe(true);
  });
});

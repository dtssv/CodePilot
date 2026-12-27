// Shared session-environment header formatting: every client renders the
// server-computed composite through this one projection so the phrasing of
// provider/search/sandbox posture cannot drift across TUI/Web/Desktop.

import { describe, expect, it } from "vitest";
import { environmentHeaderSegments } from "../src/environmentHeader.js";

function env(overrides: Record<string, unknown> = {}) {
  return {
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    search: { backend: "duckduckgo", mode: "auto" as const, keyed: false },
    profile: {
      permissionMode: "ask" as const,
      sandboxMode: "workspace-write" as const,
      backend: "seatbelt" as const,
      enforcement: "full" as const,
      missing: [],
      network: { mode: "proxy" as const, allowCount: 3 },
      filesystem: {
        strictReadModel: true,
        writableRootCount: 1,
        readableRootCount: 1,
        protectedSubpathCount: 0,
      },
      classifierActive: false,
      ignoringPersistedAllows: false,
      summary: [],
      warnings: [],
    },
    ...overrides,
  };
}

describe("environmentHeaderSegments", () => {
  it("composes provider/model, search backend, sandbox backend and network into stable segments", () => {
    const segs = environmentHeaderSegments(env() as never);
    expect(segs.join(" ")).toContain("anthropic");
    expect(segs.join(" ")).toContain("claude-sonnet-4-5");
    expect(segs.some((s) => s.includes("duckduckgo"))).toBe(true);
    expect(segs.some((s) => s.includes("seatbelt"))).toBe(true);
    expect(segs.some((s) => s.includes("workspace-write"))).toBe(true);
  });

  it("marks auto search resolution as approximate — the chain head is a starting point", () => {
    const segs = environmentHeaderSegments(env() as never);
    const searchSeg = segs.find((s) => s.includes("duckduckgo"))!;
    expect(searchSeg).toContain("auto");
  });

  it("explicit search resolution does not say auto", () => {
    const segs = environmentHeaderSegments(
      env({
        search: { backend: "brave", mode: "explicit", keyed: true },
      }) as never,
    );
    const searchSeg = segs.find((s) => s.includes("brave"))!;
    expect(searchSeg).not.toContain("auto");
  });

  it("custom engine id surfaces in the search segment", () => {
    const segs = environmentHeaderSegments(
      env({
        search: {
          backend: "custom",
          mode: "explicit",
          keyed: false,
          engineId: "searxng",
        },
      }) as never,
    );
    expect(segs.some((s) => s.includes("searxng"))).toBe(true);
  });

  it("degraded sandbox enforcement is visible, not hidden behind the backend name", () => {
    const segs = environmentHeaderSegments(
      env({
        profile: {
          ...env().profile,
          enforcement: "unavailable",
          backend: "none",
        },
      }) as never,
    );
    const sandSeg = segs.find((s) => s.includes("workspace-write")) ?? segs.find((s) => s.includes("sandbox"))!;
    expect(sandSeg).toMatch(/unavailable|unsandboxed|off/);
  });

  it("sandbox mode off renders honestly rather than implying confinement", () => {
    const segs = environmentHeaderSegments(env({ profile: { ...env().profile, sandboxMode: "off" } }) as never);
    expect(segs.some((s) => /sandbox off|unsandboxed/.test(s))).toBe(true);
  });

  it("missing provider falls back to bare model without crashing", () => {
    const e = env() as { provider?: string };
    delete e.provider;
    const segs = environmentHeaderSegments(e as never);
    expect(segs.join(" ")).toContain("claude-sonnet-4-5");
  });
});

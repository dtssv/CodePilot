import { describe, expect, test } from "vitest";
import { createDefaultBackendFactory } from "../src/factory.js";
import type { DesktopBackendChannel } from "../src/backend-desktop.js";
import { resolveBrowserExecutable } from "../src/backend-playwright.js";

function fakeChannel(): DesktopBackendChannel {
  return {
    send: async () => null,
    onEvent: () => {},
  };
}

describe("createDefaultBackendFactory backend selection", () => {
  test("auto prefers the desktop channel when one is attached", async () => {
    const factory = createDefaultBackendFactory({ enabled: true }, { desktopChannel: () => fakeChannel() });
    const backend = await factory();
    expect(backend.kind).toBe("desktop");
  });

  test("auto falls back to playwright when no desktop is attached", async () => {
    if (!resolveBrowserExecutable({})) return; // no browser binary on this host — nothing to assert against
    const factory = createDefaultBackendFactory({ enabled: true }, { desktopChannel: () => undefined });
    const backend = await factory();
    expect(backend.kind).toBe("playwright");
    await backend.close();
  });

  test("desktop-only refuses with guidance when no client is attached", async () => {
    const factory = createDefaultBackendFactory({ enabled: true, backend: "desktop" }, { desktopChannel: () => undefined });
    await expect(factory()).rejects.toMatchObject({ code: "unsupported" });
    await expect(factory()).rejects.toThrow(/browser panel/i);
  });

  test("playwright-only ignores an attached desktop channel", async () => {
    if (!resolveBrowserExecutable({})) return;
    const factory = createDefaultBackendFactory(
      { enabled: true, backend: "playwright" },
      { desktopChannel: () => fakeChannel() },
    );
    const backend = await factory();
    expect(backend.kind).toBe("playwright");
    await backend.close();
  });

  test("the lookup is live: an attachment arriving after factory creation still wins", async () => {
    let channel: DesktopBackendChannel | undefined;
    const factory = createDefaultBackendFactory({ enabled: true }, { desktopChannel: () => channel });
    channel = fakeChannel();
    const backend = await factory();
    expect(backend.kind).toBe("desktop");
  });
});

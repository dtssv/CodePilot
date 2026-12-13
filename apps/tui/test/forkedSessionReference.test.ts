/** The remote fork reference: identity is real, capability use fails loudly
 * with an attach hint, and the object never becomes a thenable trap. */

import { describe, expect, it } from "vitest";
import { forkedSessionReference } from "../src/remoteSessionFaces.js";

describe("forkedSessionReference", () => {
  const ref = forkedSessionReference("child-1", "/tmp/work");

  it("carries the forked session identity", () => {
    expect(ref.id).toBe("child-1");
    expect(ref.cwd).toBe("/tmp/work");
    expect(ref.getCwd()).toBe("/tmp/work");
  });

  it("capability use degrades with an attach hint", () => {
    expect(() => (ref.history as { getEvents(): unknown }).getEvents()).toThrow(/forked-session reference/);
    expect(() => (ref.turns as { prompt(): unknown }).prompt()).toThrow(/attach to the session/);
    expect(() => (ref.lifecycle as { dispose(): unknown }).dispose()).toThrow(/history face|lifecycle face/);
    expect(() => ref.subscribe(() => {})).toThrow(/forked-session reference/);
  });

  it("face objects are not thenable, so accidental awaits stay plain objects", async () => {
    const awaited = await (ref.history as unknown as object);
    expect(awaited).toBe(ref.history);
  });

  it("degrade errors name the face for triage", () => {
    expect(() => (ref.permissions as { getPermissionMode(): unknown }).getPermissionMode()).toThrow(/permissions face/);
    expect(() => (ref.sandbox as { getSandboxStatus(): unknown }).getSandboxStatus()).toThrow(/sandbox face/);
  });
});

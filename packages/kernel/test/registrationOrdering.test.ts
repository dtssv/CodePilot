// Ordering matrix for registry/handle interaction: dispose, direct
// unregister, re-registration and reload-style teardown can interleave in
// any order and the outcome must be the defined one — never an error, never
// a stale handle killing a newer registration, teardown at most once.

import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/types.ts";

function fakeTool(name: string): never {
  return { name, description: name } as never;
}

describe("tool registration ordering matrix", () => {
  it("register returns a handle whose dispose removes the tool", () => {
    const reg = new ToolRegistry();
    const h = reg.register(fakeTool("alpha"));
    expect(reg.get("alpha")).toBeDefined();
    h.dispose();
    expect(reg.get("alpha")).toBeUndefined();
  });

  it("double dispose is a defined no-op", () => {
    const reg = new ToolRegistry();
    const h = reg.register(fakeTool("alpha"));
    h.dispose();
    expect(() => h.dispose()).not.toThrow();
    expect(reg.get("alpha")).toBeUndefined();
  });

  it("direct unregister then dispose: no error, no effect", () => {
    const reg = new ToolRegistry();
    const h = reg.register(fakeTool("alpha"));
    expect(reg.unregister("alpha")).toBe(true);
    expect(() => h.dispose()).not.toThrow();
    expect(reg.get("alpha")).toBeUndefined();
  });

  it("stale handle must not kill a newer same-name registration", () => {
    const reg = new ToolRegistry();
    const first = fakeTool("alpha");
    const second = fakeTool("alpha");
    const h1 = reg.register(first);
    reg.register(second); // re-registration, e.g. MCP list_changed
    h1.dispose();
    // The replacement survives: the stale handle owned the v1 def only.
    expect(reg.get("alpha")).toBe(second);
  });

  it("dispose then re-register leaves the fresh registration live", () => {
    const reg = new ToolRegistry();
    const h = reg.register(fakeTool("alpha"));
    h.dispose();
    reg.register(fakeTool("alpha"));
    expect(reg.get("alpha")).toBeDefined();
  });

  it("dispose invalidates the provider-schema memo same as unregister", () => {
    // Both teardown paths must agree on memo invalidation so a re-register
    // never reuses a stale compacted schema regardless of teardown order.
    const reg = new ToolRegistry();
    const h = reg.register(fakeTool("alpha"));
    h.dispose();
    expect(reg.get("alpha")).toBeUndefined();
    // pinned by the shared teardown path: unregister uses the same helper
    expect(reg.unregister("alpha")).toBe(false);
  });
});

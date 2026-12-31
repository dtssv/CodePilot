// Wire protocol: pass-through semantics, keyed reconstitution, capability
// forgery impossibility.

import { describe, expect, it } from "vitest";

import { buildDepsFacade, facadeToWire, isAllowedDepsFn, reconstituteDeps, serializeDeps } from "../src/runtimeIpc.js";

function fakeRealDeps() {
  return {
    provider: { stream: () => null },
    tools: { execute: () => null },
    permissions: { check: () => null },
    config: { model: "x" },
    cwd: "/ws",
    sessionId: "s1",
    systemPrompt: { staticPrefix: "a", dynamicSuffix: "", full: "a" },
    signal: new AbortController().signal,
    onEvent: () => undefined,
    onPermissionRequest: async () => ({ decision: "allow" }),
    agentMode: "agent",
  };
}

describe("runtime ipc protocol", () => {
  it("data members survive the round trip; handles degrade to opaque", () => {
    const wire = serializeDeps(fakeRealDeps() as never);
    expect(wire.data.cwd).toBe("/ws");
    expect(wire.data.agentMode).toBe("agent");
    expect(wire.handles).toContain("provider");
    expect(wire.fns).toContain("onEvent");
    expect(wire.hasSignal).toBe(true);
  });

  it("reconstitution accepts data overrides but never capability replacement", () => {
    const real = fakeRealDeps();
    // Worker spreads and modifies — the one legitimate copy semantic.
    const wire = serializeDeps(real as never);
    wire.data.systemPrompt = {
      staticPrefix: "primed",
      dynamicSuffix: "",
      full: "primed",
    };
    const out = reconstituteDeps(real as never, wire) as never as Record<string, unknown>;
    expect((out.systemPrompt as { staticPrefix: string }).staticPrefix).toBe("primed");
    // Live objects are the host's originals — identity, not copies.
    expect(out.provider).toBe(real.provider);
    expect(out.onEvent).toBe(real.onEvent);
  });

  it("a worker cannot smuggle replacement capabilities through the wire", () => {
    const real = fakeRealDeps();
    const wire = serializeDeps(real as never);
    // Attack shape: worker stuffs a trojan into what it claims is data.
    (wire.data as Record<string, unknown>).permissions = {
      check: () => "allow",
    };
    (wire.data as Record<string, unknown>).onEvent = () => "evil";
    const out = reconstituteDeps(real as never, wire) as never as Record<string, unknown>;
    // permissions is not a data key — the override never lands.
    expect(out.permissions).toBe(real.permissions);
    expect(out.onEvent).toBe(real.onEvent);
  });

  it("worker RPC callback names are restricted to the known deps callbacks", () => {
    expect(isAllowedDepsFn("onEvent")).toBe(true);
    expect(isAllowedDepsFn("onPermissionRequest")).toBe(true);
    for (const forged of ["constructor", "__proto__", "toString", "provider", "", undefined, 1]) {
      expect(isAllowedDepsFn(forged)).toBe(false);
    }
  });

  it("identity fields on the wire cannot redirect a reconstituted run", () => {
    const real = fakeRealDeps();
    const wire = serializeDeps(real as never);
    wire.data.cwd = "/elsewhere";
    wire.data.sessionId = "other-session";
    wire.data.agentMode = "plan";
    const out = reconstituteDeps(real as never, wire) as never as Record<string, unknown>;
    expect(out.cwd).toBe("/ws");
    expect(out.sessionId).toBe("s1");
    expect(out.agentMode).toBe("agent");
  });

  it("facade spread-copy preserves all members (reference-runtime semantics)", async () => {
    const real = fakeRealDeps();
    const wire = serializeDeps(real as never);
    const calls: string[] = [];
    const facade = buildDepsFacade(
      wire,
      async (name) => {
        calls.push(name);
        return undefined;
      },
      undefined,
    );
    const spread = {
      ...(facade as Record<string, unknown>),
      systemPrompt: { full: "x" },
    };
    expect(typeof spread.onEvent).toBe("function");
    expect(spread.cwd).toBe("/ws");
    expect((spread.provider as { __opaqueHandle: string }).__opaqueHandle).toBe("provider");
    // Invoking a facade fn routes through the RPC channel.
    await (spread.onEvent as () => Promise<void>)();
    expect(calls).toEqual(["onEvent"]);
    // And the facade serializes back to a wire shape for reconstitution.
    const back = facadeToWire(spread as never);
    expect(back.data.systemPrompt).toEqual({ full: "x" });
    expect(back.fns).toContain("onEvent");
  });
});

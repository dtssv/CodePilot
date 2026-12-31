// Leaf-ownership characterization for the plugin-runtime wire protocol —
// the security-critical invariant: the wire is adversarial. A worker crafts
// it wholesale, so reconstitution must accept ONLY data-member overrides —
// a forged handle or function can never cross into host capabilities.
import { describe, expect, test } from "vitest";
import { buildDepsFacade, facadeToWire, reconstituteDeps, serializeDeps } from "../src/runtimeIpc.js";

describe("serializeDeps — shapes crossing the boundary", () => {
  test("data members serialize as values; live objects and functions degrade to names", () => {
    const wire = serializeDeps({
      cwd: "/work",
      sessionId: "s1",
      provider: { live: "object" },
      onEvent: () => {},
      signal: new AbortController().signal,
    });
    expect(wire.data.cwd).toBe("/work");
    expect(wire.data.sessionId).toBe("s1");
    // The live object never crosses — only its handle name.
    expect(wire.handles).toContain("provider");
    expect(JSON.stringify(wire)).not.toContain("live");
    expect(wire.fns).toContain("onEvent");
    expect(wire.hasSignal).toBe(true);
  });

  test("members absent from deps never appear in the wire shape", () => {
    const wire = serializeDeps({ cwd: "/work" });
    expect(wire.handles).toEqual([]);
    expect(wire.fns).toEqual([]);
    expect(wire.hasSignal).toBe(false);
    expect(wire.data).toEqual({ cwd: "/work" });
  });
});

describe("reconstituteDeps — the adversarial-wire invariant", () => {
  test("mutable snapshot data overrides apply while host identity stays fixed", () => {
    const host = {
      cwd: "/host",
      sessionId: "s1",
      agentMode: "agent",
      systemPrompt: { full: "host" },
      provider: { host: true },
      onEvent: () => "host-fn",
    };
    const out = reconstituteDeps(host, {
      data: {
        cwd: "/work",
        sessionId: "forged",
        agentMode: "plan",
        systemPrompt: { full: "override" },
      },
      handles: ["provider"],
      fns: ["onEvent"],
      hasSignal: false,
    });
    expect(out.systemPrompt).toEqual({ full: "override" });
    expect(out.cwd).toBe("/host");
    expect(out.sessionId).toBe("s1");
    expect(out.agentMode).toBe("agent");
    // Host live objects and functions survive untouched.
    expect((out.provider as { host: boolean }).host).toBe(true);
    expect((out.onEvent as () => string)()).toBe("host-fn");
  });

  test("FORGED data keys outside the whitelist are dropped — a worker cannot inject capabilities", () => {
    const host = { cwd: "/host", permissions: { hostOwned: true } };
    const forged = {
      data: {
        cwd: "/work",
        permissions: { forged: true },
        tools: "evil",
        systemPrompt: "injected",
      } as never,
      handles: [],
      fns: [],
      hasSignal: false,
    };
    const out = reconstituteDeps(host, forged);
    // systemPrompt IS on the data whitelist — it legitimately crosses.
    expect(out.systemPrompt).toBe("injected");
    // permissions/tools are NOT data keys — the forgery is dropped, host values survive.
    expect((out.permissions as { hostOwned: boolean }).hostOwned).toBe(true);
    expect(out.tools).toBeUndefined();
  });

  test("wire fn/handle claims never override host functions even when the host lacks them", () => {
    const host = { cwd: "/host" };
    const out = reconstituteDeps(host, {
      data: {},
      handles: ["provider"],
      fns: ["onEvent"],
      hasSignal: false,
    });
    expect(out.provider).toBeUndefined();
    expect(out.onEvent).toBeUndefined();
  });
});

describe("buildDepsFacade / facadeToWire — worker-side round trip", () => {
  test("fn members become async RPC stubs routing through callFn", async () => {
    const calls: Array<{ name: string; args: unknown[] }> = [];
    const facade = buildDepsFacade(
      { data: { cwd: "/w" }, handles: [], fns: ["onEvent"], hasSignal: false },
      async (name, args) => {
        calls.push({ name, args });
        return "result";
      },
      undefined,
    );
    const r = await (facade.onEvent as (a: unknown) => Promise<unknown>)("evt");
    expect(r).toBe("result");
    expect(calls).toEqual([{ name: "onEvent", args: ["evt"] }]);
  });

  test("handles become frozen opaque tokens — never inspectable content", () => {
    const facade = buildDepsFacade({ data: {}, handles: ["provider"], fns: [], hasSignal: false }, async () => null, undefined);
    const token = facade.provider as { __opaqueHandle: string };
    expect(token.__opaqueHandle).toBe("provider");
    expect(Object.isFrozen(token)).toBe(true);
  });

  test("facadeToWire strips everything but data — stubs and handles are already host-owned", () => {
    const facade = {
      cwd: "/w",
      onEvent: () => {},
      provider: { __opaqueHandle: "provider" },
      signal: undefined,
    };
    const wire = facadeToWire(facade);
    expect(wire.data).toEqual({ cwd: "/w" });
    // handle/fn names are reported but no content — the round trip is lossless by design.
    expect(wire.handles).toContain("provider");
    expect(wire.fns).toContain("onEvent");
    expect(JSON.stringify(wire.data)).not.toContain("opaqueHandle");
  });
});

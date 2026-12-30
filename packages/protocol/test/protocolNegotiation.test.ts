// Protocol versioning & capability negotiation.
// - initialize advertises fine-grained features + the additive minor counter
// - client helpers treat absent keys/maps as unsupported (safe direction)
// - forward tolerance: unknown fields flow both ways without rejection
// - compatibility matrix: pinned behaviour for old/new client/server pairs

import { describe, expect, it } from "vitest";
import { FEATURE_KEYS, PROTOCOL_MINOR, PROTOCOL_VERSION, featureSupported, missingFeatures, negotiateProtocolVersion } from "../src/rpc.js";
import { InitializeResultSchema } from "../src/server/wireSchemas.js";

describe("initialize advertisement", () => {
  it("server result schema accepts the WS11 shape (features + minor)", () => {
    const parsed = InitializeResultSchema.parse({
      protocolVersion: PROTOCOL_VERSION,
      protocolMinor: PROTOCOL_MINOR,
      capabilities: {
        tools: ["bash"],
        providers: ["openai"],
        modes: ["agent"],
        features: { task: true, team: true },
      },
    });
    expect(parsed.protocolMinor).toBe(PROTOCOL_MINOR);
    expect(parsed.capabilities.features?.team).toBe(true);
  });

  it("every advertised feature key is part of the shared vocabulary", () => {
    // Guards the client/server shared vocabulary: a server advertising a key
    // the client helpers do not know would be a silent contract break.
    const serverFeatures = [
      "task",
      "team",
      "teamIsolation",
      "backgroundSubagents",
      "goalLoops",
      "hooks",
      "mcp",
      "inlineCompletion",
      "terminal",
      "workspaceWatch",
      "memoryWrite",
    ];
    for (const f of serverFeatures) {
      expect(FEATURE_KEYS).toContain(f);
    }
  });
});

describe("client-side capability gating", () => {
  it("present true feature → supported", () => {
    expect(featureSupported({ capabilities: { features: { team: true } } }, "team")).toBe(true);
  });

  it("absent key → unsupported (never infer from version)", () => {
    expect(featureSupported({ capabilities: { features: {} } }, "team")).toBe(false);
  });

  it("pre-WS11 server (no features map at all) → everything unsupported", () => {
    const legacyInit = {
      capabilities: { tools: ["bash"], providers: [], modes: [] },
    };
    expect(featureSupported(legacyInit, "team")).toBe(false);
    expect(missingFeatures(legacyInit, ["team", "task"])).toEqual(["team", "task"]);
  });

  it("missingFeatures returns exactly the unsupported subset", () => {
    const init = { capabilities: { features: { task: true, team: false } } };
    expect(missingFeatures(init, ["task", "team", "hooks"])).toEqual(["team", "hooks"]);
    expect(missingFeatures(init, ["task"])).toEqual([]);
  });

  it("null/undefined init never crashes the gate", () => {
    expect(featureSupported(null, "team")).toBe(false);
    expect(featureSupported(undefined, "team")).toBe(false);
  });
});

describe("version negotiation", () => {
  it("in-range client version negotiates", () => {
    const r = negotiateProtocolVersion(PROTOCOL_VERSION);
    expect(r.ok).toBe(true);
  });

  it("out-of-range client version is rejected with the supported window", () => {
    const r = negotiateProtocolVersion(999);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.supported).toBeTruthy();
      expect(r.reason).toContain("999");
    }
  });

  it("non-integer versions are rejected structurally", () => {
    expect(negotiateProtocolVersion("1").ok).toBe(false);
    expect(negotiateProtocolVersion(1.5).ok).toBe(false);
    expect(negotiateProtocolVersion(undefined).ok).toBe(false);
  });
});

describe("forward tolerance", () => {
  it("unknown fields in the initialize RESULT do not break parsing", () => {
    // A newer server adding fields must never break an older client's parse
    // of the result — zod strips unknown keys by default.
    const parsed = InitializeResultSchema.parse({
      protocolVersion: 1,
      capabilities: {
        tools: [],
        providers: [],
        modes: [],
        futureFieldClientDoesNotKnow: { nested: true },
      },
      serverFutureField: "anything",
    });
    expect(parsed.protocolVersion).toBe(1);
    expect((parsed as Record<string, unknown>).serverFutureField).toBeUndefined();
  });

  it("unknown feature keys in the map are ignored by gating (not errors)", () => {
    // Newer server advertising a feature this client never heard of: the
    // client simply never gates on it — and known keys still work.
    const init = {
      capabilities: { features: { team: true, futureFeature2042: true } },
    };
    expect(featureSupported(init, "team")).toBe(true);
    expect(missingFeatures(init, FEATURE_KEYS).includes("team")).toBe(false);
  });
});

describe("compatibility matrix (pinned semantics)", () => {
  // Rows: [client major, server accepts?] — the integer-major scheme rejects
  // any version outside [MIN, MAX]; additive minor never gates.
  const rows: Array<{ client: number; accepted: boolean; note: string }> = [
    {
      client: PROTOCOL_VERSION,
      accepted: true,
      note: "same-major client always negotiates",
    },
    { client: 0, accepted: false, note: "pre-1 client is outside the window" },
    {
      client: 2,
      accepted: false,
      note: "next-major client must wait for a server window",
    },
  ];
  for (const row of rows) {
    it(`client v${row.client}: ${row.note}`, () => {
      expect(negotiateProtocolVersion(row.client).ok).toBe(row.accepted);
    });
  }

  it("new client + old server: missing capability is detectable, not silent", () => {
    // Simulates a capability-aware client talking to a server without the
    // features map: the client can enumerate exactly what it cannot use.
    const oldServerInit = {
      protocolVersion: 1,
      capabilities: {
        tools: ["bash"],
        providers: ["openai"],
        modes: ["agent"],
      },
    };
    const missing = missingFeatures(oldServerInit, ["team", "backgroundSubagents"]);
    expect(missing).toEqual(["team", "backgroundSubagents"]);
  });

  it("old client + new server: additive fields strip cleanly (clear degradation)", () => {
    // Simulates an older client parsing a newer result: unknown keys strip,
    // the known surface parses identically — the client degrades by simply
    // not knowing the new capabilities exist.
    const wire = {
      protocolVersion: 1,
      protocolMinor: PROTOCOL_MINOR,
      capabilities: {
        tools: ["bash"],
        providers: [],
        modes: [],
        features: { team: true },
      },
    };
    const parsed = InitializeResultSchema.parse(wire);
    expect(parsed.protocolVersion).toBe(1);
    // The minor is schema-known so it survives — but a client that predates it
    // would never read it, and nothing breaks either way.
  });
});

// ---------------------------------------------------------------------------
// Bidirectional negotiation: client requirements/capabilities in initialize
// ---------------------------------------------------------------------------

describe("bidirectional capability negotiation", () => {
  const ctxWith = (features: Record<string, boolean>) =>
    ({
      capabilities: { features },
      clientCapabilities: {},
      sessions: new Map(),
      sessionSubs: new Map(),
      terminals: { disposeAll() {} },
    }) as never;

  it("handshake fails fast naming every missing required feature", async () => {
    const { handleInitialize } = await import("../src/server/handlers/lifecycle.js");
    const ctx = ctxWith({ task: true });
    await expect(
      handleInitialize(ctx, {
        protocolVersion: 1,
        clientInfo: { name: "test", version: "0" },
        requiredFeatures: ["task", "mcp", "hooks"],
      }),
    ).rejects.toMatchObject({
      code: -32003,
      data: { missing: ["mcp", "hooks"] },
    });
  }, 60_000);

  it("satisfied requirements pass and client capabilities are recorded per connection", async () => {
    const { handleInitialize } = await import("../src/server/handlers/lifecycle.js");
    const ctx = ctxWith({ task: true, mcp: true }) as {
      clientCapabilities: Record<string, boolean>;
    };
    await handleInitialize(ctx, {
      protocolVersion: 1,
      clientInfo: { name: "test", version: "0" },
      requiredFeatures: ["task"],
      clientCapabilities: { interactivePrompts: false },
    });
    expect(ctx.clientCapabilities).toEqual({ interactivePrompts: false });
  });

  it("undeclared requiredFeatures imposes nothing (forward tolerance)", async () => {
    const { handleInitialize } = await import("../src/server/handlers/lifecycle.js");
    const ctx = ctxWith({});
    const result = await handleInitialize(ctx, {
      protocolVersion: 1,
      clientInfo: { name: "test", version: "0" },
    });
    expect(result.protocolVersion).toBe(1);
  });

  it("prompt routing gate: absent key keeps legacy capable, explicit false opts out", async () => {
    const { clientAcceptsPrompts } = await import("../src/rpc.js");
    expect(clientAcceptsPrompts(undefined)).toBe(true);
    expect(clientAcceptsPrompts({})).toBe(true);
    expect(clientAcceptsPrompts({ interactivePrompts: true })).toBe(true);
    expect(clientAcceptsPrompts({ interactivePrompts: false })).toBe(false);
  });
});

describe("bidirectional negotiation", () => {
  async function initWith(params: Record<string, unknown>, features: Record<string, boolean> = { task: true }) {
    const { handleInitialize } = await import("../src/server/handlers/lifecycle.js");
    const ctx = {
      capabilities: { tools: [], providers: [], modes: [], features },
      clientCapabilities: undefined as unknown,
      initialized: false,
    };
    const result = await handleInitialize(
      ctx as never,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "test", version: "0" },
        ...params,
      } as never,
    );
    return { result, ctx };
  }

  it("requiredFeatures the server advertises negotiates cleanly", async () => {
    const { result } = await initWith({ requiredFeatures: ["task"] }, { task: true });
    expect(result.capabilities.features?.task).toBe(true);
  });

  it("requiredFeatures the server lacks fails the handshake naming every missing key", async () => {
    await expect(initWith({ requiredFeatures: ["task", "telepathy", "timeTravel"] }, { task: true })).rejects.toThrow(
      /missing required capabilities: telepathy, timeTravel/,
    );
  });

  it("absent requiredFeatures imposes no constraint", async () => {
    const { result } = await initWith({}, {});
    expect(result.protocolVersion).toBe(PROTOCOL_VERSION);
  });

  it("clientCapabilities land on the connection context for server-side narrowing", async () => {
    const { ctx } = await initWith({
      clientCapabilities: { interactivePrompts: false },
    });
    expect((ctx as { clientCapabilities: Record<string, boolean> }).clientCapabilities).toEqual({
      interactivePrompts: false,
    });
  });

  it("clientAcceptsPrompts: explicit false narrows, absence and true accept", async () => {
    const { clientAcceptsPrompts } = await import("../src/rpc.js");
    expect(clientAcceptsPrompts({ interactivePrompts: false })).toBe(false);
    expect(clientAcceptsPrompts({ interactivePrompts: true })).toBe(true);
    expect(clientAcceptsPrompts({})).toBe(true);
    expect(clientAcceptsPrompts(undefined)).toBe(true);
  });
});

// The contracts layer (types/) is the factual source for shared shapes:
// these tests exercise it directly — no core runtime wiring — and prove the
// zod wire schemas in config/ round-trip the hand-written gateway contracts.

import { describe, expect, it } from "vitest";

import { REASONING_EFFORT_CHOICES, REASONING_EFFORTS, REASONING_EFFORTS_NO_OFF, type ReasoningEffort } from "@codepilot/contracts/reasoningEffort.js";
import { STATUS_LINE_PRESETS, type StatusLineConfig, type StatusLineItem } from "@codepilot/contracts/statusLine.js";
import { SESSION_FORMAT_VERSION } from "@codepilot/contracts/session.js";
import { CORE_VERSION } from "../src/version.js";
import type { GatewayConfig } from "@codepilot/contracts/config.js";
import type { NetworkTarget } from "@codepilot/contracts/permissions.js";
import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import { GatewayConfigSchema, GatewayTokenSchema } from "../src/schema.js";

describe("contracts layer: reasoning effort", () => {
  it("level tuples are consistent and ascending-complete", () => {
    expect(REASONING_EFFORTS).toHaveLength(6);
    expect([...REASONING_EFFORTS_NO_OFF]).toEqual([...REASONING_EFFORTS]);
    expect(REASONING_EFFORT_CHOICES[0]).toBe("off");
    expect(REASONING_EFFORT_CHOICES.slice(1)).toEqual([...REASONING_EFFORTS]);
    const effort: ReasoningEffort = "high";
    expect(REASONING_EFFORTS).toContain(effort);
  });
});

describe("contracts layer: status line", () => {
  it("every preset item is a valid StatusLineItem and presets cover the documented names", () => {
    const valid: readonly StatusLineItem[] = ["model", "mode", "context", "branch", "cwd", "session", "rate"];
    for (const [name, items] of Object.entries(STATUS_LINE_PRESETS)) {
      expect(["minimal", "default", "verbose"]).toContain(name);
      for (const item of items) expect(valid).toContain(item);
    }
    const preset: StatusLineConfig = { type: "preset", items: ["model"] };
    const command: StatusLineConfig = { type: "command", command: "echo hi" };
    expect(preset.type).toBe("preset");
    expect(command.type).toBe("command");
  });
});

describe("contracts layer: version facts", () => {
  it("session format version is a positive integer and core version is non-empty", () => {
    expect(Number.isInteger(SESSION_FORMAT_VERSION)).toBe(true);
    expect(SESSION_FORMAT_VERSION).toBeGreaterThan(0);
    expect(typeof CORE_VERSION).toBe("string");
    expect(CORE_VERSION.length).toBeGreaterThan(0);
  });
});

describe("contracts layer: gateway schema round-trip", () => {
  it("a contract-shaped config parses through the wire schema unchanged", () => {
    const config: GatewayConfig = {
      enabled: true,
      endpoint: "/v1/gateway",
      maxBodyBytes: 1024,
      rateLimit: { rpm: 60, tpm: 100000 },
      tokens: [
        {
          id: "tok-1",
          label: "ci",
          hash: "sha256:abc",
          token: "plaintext",
          hint: "text",
          createdAt: "2026-01-01T00:00:00Z",
          expiresAt: "2027-01-01T00:00:00Z",
          revokedAt: undefined,
        },
      ],
    };
    const parsed = GatewayConfigSchema.parse(config);
    expect(parsed).toEqual({
      ...config,
      tokens: [{ ...config.tokens![0]!, revokedAt: undefined }],
    });
    // The parsed output is assignable back to the contract type — drift in
    // either direction fails here, not at a distant consumer.
    const roundTrip: GatewayConfig = parsed;
    expect(roundTrip.tokens).toHaveLength(1);
  });

  it("the wire schema still rejects what the contract cannot express", () => {
    expect(() => GatewayTokenSchema.parse({ id: "", hash: "sha256:x", createdAt: "x" })).toThrow();
    expect(() =>
      GatewayConfigSchema.parse({
        tokens: [
          { id: "dup", hash: "h", createdAt: "x" },
          { id: "dup", hash: "h", createdAt: "x" },
        ],
      }),
    ).toThrow(/duplicate token id/);
  });
});

describe("contracts layer: tool permission descriptor", () => {
  it("is satisfied by metadata-only shapes and by full tool definitions", () => {
    const minimal: ToolPermissionDescriptor = {
      name: "bash",
      permission: "execute",
    };
    expect(minimal.name).toBe("bash");
    const target: NetworkTarget = {
      hosts: ["example.com"],
      kind: "fetch",
      method: "GET",
    };
    // A full ToolDef-shaped object (input narrowed by its own schema) must
    // satisfy the descriptor structurally — the engine consumes either.
    const full = {
      name: "web_fetch",
      permission: "network" as const,
      source: "builtin" as const,
      container: false,
      networkTarget(input: { url: string }): NetworkTarget | undefined {
        return input.url ? target : undefined;
      },
    };
    const asDescriptor: ToolPermissionDescriptor = full;
    expect(asDescriptor.networkTarget?.({ url: "https://example.com" })).toEqual(target);
  });
});

// loop-algebra acceptance (review prescription): the truncation / illegal-JSON /
// provider-complete decision matrix is provable without mocking a provider —
// the exact three cases the extraction was mandated to cover.

import { describe, expect, it } from "vitest";
import { decideBatchCall, stubResultFor } from "../src/agent-run/loopAlgebra.js";
import { makeUnparsedInput } from "@codepilot/contracts/unparsedInput.js";
import type { ToolUseBlock } from "@codepilot/contracts/blocks.js";

function call(input: unknown): ToolUseBlock {
  return {
    type: "tool_use",
    id: "t1",
    name: "read_file",
    input,
  } as ToolUseBlock;
}

describe("decideBatchCall decision matrix", () => {
  it("complete parsed call runs — even when the stream truncated afterwards", () => {
    // The truncation policy: fully-parsed calls are complete model intent;
    // nothing in flight is revoked because the stream ran out of tokens.
    const decision = decideBatchCall(call({ path: "a.ts" }), true);
    expect(decision.kind).toBe("run");
  });

  it("complete parsed call runs in a healthy batch", () => {
    expect(decideBatchCall(call({ path: "a.ts" }), false).kind).toBe("run");
  });

  it("illegal-JSON call in a truncated batch is refused as interruption (resume-inviting)", () => {
    const decision = decideBatchCall(call(makeUnparsedInput('{"path":')), true);
    expect(decision.kind).toBe("stub");
    if (decision.kind === "stub") {
      expect(decision.result.isError).toBe(true);
      expect(decision.result.error?.code).toBe("interrupted");
      expect(decision.result.error?.retryable).toBe(true);
    }
  });

  it("illegal-JSON call in a healthy batch is refused as validation failure (corrective-inviting)", () => {
    const decision = decideBatchCall(call(makeUnparsedInput('{"path":')), false);
    expect(decision.kind).toBe("stub");
    if (decision.kind === "stub") {
      expect(decision.result.error?.code).toBe("validation_failed");
      // distinct from interruption: the model must re-emit, not resume
      expect(decision.result.error?.code).not.toBe("interrupted");
    }
  });

  it("stubResultFor is pure — same input, structurally equal output, no shared mutation", () => {
    const a = stubResultFor("malformed");
    const b = stubResultFor("malformed");
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });
});

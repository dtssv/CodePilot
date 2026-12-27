// parseArgs contract: --flag=value, --flag value, boolean flags, and
// positional separation — the parsing every CLI invocation depends on.

import { describe, expect, it } from "vitest";

import { parseArgs } from "../src/cli/args.js";

describe("parseArgs", () => {
  it("--key=value splits on the first equals sign", () => {
    const out = parseArgs(["--model=gpt-4o=extra"]);
    expect(out.flags.model).toBe("gpt-4o=extra");
  });

  it("--key value consumes the next non-flag token", () => {
    const out = parseArgs(["--model", "gpt-4o"]);
    expect(out.flags.model).toBe("gpt-4o");
  });

  it("--key followed by another flag is boolean true", () => {
    const out = parseArgs(["--yolo", "--model", "x"]);
    expect(out.flags.yolo).toBe(true);
    expect(out.flags.model).toBe("x");
  });

  it("trailing --key with no value is boolean true", () => {
    expect(parseArgs(["--yolo"]).flags.yolo).toBe(true);
  });

  it("bare tokens collect as positional in order", () => {
    const out = parseArgs(["run", "do the thing", "--quiet"]);
    expect(out.positional).toEqual(["run", "do the thing"]);
    expect(out.flags.quiet).toBe(true);
  });

  it("mixed forms coexist", () => {
    const out = parseArgs(["serve", "--port=8080", "--host", "0.0.0.0", "--no-open"]);
    expect(out.positional).toEqual(["serve"]);
    expect(out.flags).toEqual({
      port: "8080",
      host: "0.0.0.0",
      "no-open": true,
    });
  });

  it("empty argv yields empty parse", () => {
    expect(parseArgs([])).toEqual({ positional: [], flags: {} });
  });
});

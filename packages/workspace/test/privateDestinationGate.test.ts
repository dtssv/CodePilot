import { describe, expect, it } from "vitest";
import { privateDestinationGate } from "@codepilot/workspace/netLookup.js";

describe("privateDestinationGate", () => {
  it("refuses literal loopback, RFC1918, and metadata addresses", async () => {
    for (const url of ["http://127.0.0.1/", "http://10.0.0.1/", "http://192.168.1.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/"]) {
      expect(await privateDestinationGate(url, false), url).toMatch(/refusing/);
    }
  });

  it("allows a public literal address", async () => {
    expect(await privateDestinationGate("http://1.1.1.1/", false)).toBeUndefined();
  });

  it("refuses a hostname whose current answers include a private address", async () => {
    const refusal = await privateDestinationGate("http://rebind.example/", false, async () => [
      { address: "1.1.1.1", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ]);
    expect(refusal).toMatch(/127\.0\.0\.1/);
  });

  it("refuses a later lookup that flipped from public to private (rebinding)", async () => {
    let n = 0;
    const lookup = async () => {
      n += 1;
      return n === 1 ? [{ address: "1.1.1.1", family: 4 }] : [{ address: "169.254.169.254", family: 4 }];
    };
    expect(await privateDestinationGate("http://flip.example/", false, lookup)).toBeUndefined();
    expect(await privateDestinationGate("http://flip.example/", false, lookup)).toMatch(/169\.254\.169\.254/);
  });

  it("skips the gate when allowLocal is set", async () => {
    expect(await privateDestinationGate("http://127.0.0.1/", true)).toBeUndefined();
  });
});

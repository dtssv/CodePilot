// RegistrationHandle is the unified teardown contract for every dynamic
// registration (tool/provider/hook/skill/MCP). Its invariants live here so
// no registration site can drift: teardown runs at most once, concurrent
// dispose shares one in-flight teardown, faults never retry, and the
// disposed state is synchronously observable.

import { describe, expect, it } from "vitest";
import { createRegistrationHandle } from "../src/registration.ts";

describe("createRegistrationHandle", () => {
  it("runs teardown exactly once across repeated dispose calls", () => {
    let runs = 0;
    const h = createRegistrationHandle(() => {
      runs++;
    });
    expect(h.disposed).toBe(false);
    h.dispose();
    expect(h.disposed).toBe(true);
    h.dispose();
    h.dispose();
    expect(runs).toBe(1);
  });

  it("shares one in-flight async teardown between concurrent disposers", async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = createRegistrationHandle(async () => {
      runs++;
      await gate;
    });
    const first = h.dispose();
    const second = h.dispose();
    expect(h.disposed).toBe(true); // synchronously observable once disposing
    release();
    await first;
    await second;
    h.dispose();
    expect(runs).toBe(1);
  });

  it("a throwing teardown still disposes and never re-runs", () => {
    let runs = 0;
    const h = createRegistrationHandle(() => {
      runs++;
      throw new Error("teardown fault");
    });
    expect(() => h.dispose()).toThrow("teardown fault");
    expect(h.disposed).toBe(true);
    expect(() => h.dispose()).not.toThrow();
    expect(runs).toBe(1);
  });

  it("a rejecting async teardown never re-runs and the rejection reaches the first disposer", async () => {
    let runs = 0;
    const h = createRegistrationHandle(async () => {
      runs++;
      throw new Error("async fault");
    });
    await expect(h.dispose()).rejects.toThrow("async fault");
    expect(h.disposed).toBe(true);
    await h.dispose(); // must not re-run, must not reject again
    expect(runs).toBe(1);
  });
});

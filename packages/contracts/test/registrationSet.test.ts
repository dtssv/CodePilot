// RegistrationSet groups the handles of one resolution era so teardown is
// era-scoped rather than scan-based: revoke-and-dispose runs at most once,
// and admissions after revocation are refused — the defined behavior for a
// stale toolkit firing after its runtime was torn down.

import { describe, expect, it } from "vitest";
import { createRegistrationHandle, createRegistrationSet } from "../src/registration.ts";

describe("createRegistrationSet", () => {
  it("revokeAndDispose disposes every admitted handle exactly once", () => {
    const set = createRegistrationSet();
    let a = 0;
    let b = 0;
    set.add(createRegistrationHandle(() => a++));
    set.add(createRegistrationHandle(() => b++));
    set.revokeAndDispose();
    expect(a).toBe(1);
    expect(b).toBe(1);
    expect(set.revoked).toBe(true);
  });

  it("double revokeAndDispose is a no-op", () => {
    const set = createRegistrationSet();
    let a = 0;
    set.add(createRegistrationHandle(() => a++));
    set.revokeAndDispose();
    set.revokeAndDispose();
    expect(a).toBe(1);
  });

  it("add after revocation is refused — the caller must not register", () => {
    const set = createRegistrationSet();
    set.revokeAndDispose();
    let runs = 0;
    const accepted = set.add(createRegistrationHandle(() => runs++));
    expect(accepted).toBe(false);
    expect(runs).toBe(0);
  });

  it("handles admitted before revocation do not leak when dispose throws", () => {
    const set = createRegistrationSet();
    let reached = 0;
    set.add(
      createRegistrationHandle(() => {
        throw new Error("faulty teardown");
      }),
    );
    set.add(createRegistrationHandle(() => reached++));
    expect(() => set.revokeAndDispose()).not.toThrow();
    // The faulty teardown did not abort disposal of the remaining handles.
    expect(reached).toBe(1);
  });

  it("async handle teardowns are all awaited by the returned promise", async () => {
    const set = createRegistrationSet();
    const order: string[] = [];
    set.add(
      createRegistrationHandle(async () => {
        await new Promise((r) => setTimeout(r, 5));
        order.push("async");
      }),
    );
    set.add(createRegistrationHandle(() => order.push("sync")));
    await set.revokeAndDispose();
    expect(order.sort()).toEqual(["async", "sync"]);
  });
});

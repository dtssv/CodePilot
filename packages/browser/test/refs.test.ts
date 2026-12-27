import { describe, expect, test } from "vitest";
import { RefTable } from "../src/refs.js";

function node(role: string, name: string) {
  return { role, name, tag: "div", backendKey: `k-${role}-${name}` };
}

describe("RefTable", () => {
  test("assigns sequential refs within a generation", () => {
    const table = new RefTable();
    const records = table.assign(1, [node("textbox", "user"), node("button", "sign in")]);
    expect(records.map((r) => r.ref)).toEqual(["e1", "e2"]);
    expect(records.every((r) => r.generation === 1)).toBe(true);
  });

  test("resolves a ref allocated in the current generation", () => {
    const table = new RefTable();
    table.assign(1, [node("button", "sign in")]);
    const resolved = table.resolve("e1", 1);
    expect(resolved).toMatchObject({ ok: true });
    if (resolved.ok) {
      expect(resolved.record.role).toBe("button");
      expect(resolved.record.backendKey).toBe("k-button-sign in");
    }
  });

  test("never reuses ref numbers across generations", () => {
    const table = new RefTable();
    table.assign(1, [node("button", "a")]);
    const second = table.assign(2, [node("button", "b")]);
    expect(second[0]?.ref).toBe("e2");
  });

  test("reports stale_ref for a ref from an older generation", () => {
    const table = new RefTable();
    table.assign(1, [node("button", "a")]);
    table.assign(2, [node("button", "b")]);
    const resolved = table.resolve("e1", 2);
    expect(resolved).toEqual({ ok: false, error: "stale_ref" });
  });

  test("reports no_such_ref for an unknown ref", () => {
    const table = new RefTable();
    table.assign(1, [node("button", "a")]);
    expect(table.resolve("e99", 1)).toEqual({
      ok: false,
      error: "no_such_ref",
    });
  });

  test("preserves role/name/box metadata through resolution", () => {
    const table = new RefTable();
    table.assign(1, [
      {
        ...node("textbox", "password"),
        box: { x: 1, y: 2, width: 3, height: 4 },
      },
    ]);
    const resolved = table.resolve("e1", 1);
    if (!resolved.ok) throw new Error("expected resolution");
    expect(resolved.record.box).toEqual({ x: 1, y: 2, width: 3, height: 4 });
  });
});

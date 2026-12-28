// userBash: execution capture, output capping, event persistence semantics.

import { describe, expect, it } from "vitest";
import { abortUserBash, execUserBash, flushUserBashDeferral, sessionRunUserBash } from "@codepilot/session/userBash.js";
import type { Event } from "../src/types.js";

describe("execUserBash", () => {
  it("captures stdout with the exit code", async () => {
    const r = await execUserBash("echo hello-userbash", process.cwd());
    expect(r.output.trim()).toBe("hello-userbash");
    expect(r.exitCode).toBe(0);
    expect(r.truncated).toBe(false);
  });

  it("captures stderr merged into the output", async () => {
    const r = await execUserBash("echo errline 1>&2", process.cwd());
    expect(r.output).toContain("errline");
  });

  it("reports non-zero exit codes without throwing", async () => {
    const r = await execUserBash("exit 42", process.cwd());
    expect(r.exitCode).toBe(42);
  });

  it("truncates oversized output keeping the newest bytes", async () => {
    const r = await execUserBash("node -e \"console.log('x'.repeat(120*1024)); console.log('TAIL-MARKER')\"", process.cwd());
    expect(r.truncated).toBe(true);
    expect(r.output).toContain("TAIL-MARKER");
    expect(r.output.length).toBeLessThan(120 * 1024);
  });
});

describe("sessionRunUserBash", () => {
  it("persists and notifies a user_bash event", async () => {
    const persisted: Event[] = [];
    const notified: Event[] = [];
    const host = {
      cwd: process.cwd(),
      config: {},
      events: [] as Event[],
      appendEvent: (e: Event) => {
        host.events.push(e);
      },
      turns: { isBusy: () => false },
      persistEvent: async (e: Event) => {
        persisted.push(e);
      },
      notify: (e: Event) => {
        notified.push(e);
      },
    };
    const ev = await sessionRunUserBash(host, "echo roundtrip");
    expect(persisted).toHaveLength(1);
    // Streaming chunks ride the same notify channel as ephemeral events;
    // exactly one of the notifications is the durable user_bash itself.
    expect(notified.filter((e) => e.type === "user_bash")).toHaveLength(1);
    expect(notified.some((e) => e.type === "user_bash_output")).toBe(true);
    expect(host.events).toHaveLength(1);
    expect(ev.type).toBe("user_bash");
    if (ev.type === "user_bash") {
      expect(ev.output.trim()).toBe("roundtrip");
      expect(ev.excludeFromContext).toBeUndefined();
    }
  });

  it("marks excludeFromContext on the !! form", async () => {
    const host = {
      cwd: process.cwd(),
      config: {},
      events: [] as Event[],
      appendEvent: (e: Event) => {
        host.events.push(e);
      },
      turns: { isBusy: () => false },
      persistEvent: async () => {},
      notify: () => {},
    };
    const ev = await sessionRunUserBash(host, "true", {
      excludeFromContext: true,
    });
    if (ev.type === "user_bash") expect(ev.excludeFromContext).toBe(true);
  });
});

describe("sessionRunUserBash deferral", () => {
  function busyHost() {
    const persisted: Event[] = [];
    const notified: Event[] = [];
    const host = {
      cwd: process.cwd(),
      config: {},
      events: [] as Event[],
      appendEvent: (e: Event) => {
        host.events.push(e);
      },
      turns: { isBusy: () => true },
      persistEvent: async (e: Event) => {
        persisted.push(e);
      },
      notify: (e: Event) => {
        notified.push(e);
      },
    };
    return { host, persisted, notified };
  }

  it("defers the durable event while the session is busy", async () => {
    const { host, persisted, notified } = busyHost();
    await sessionRunUserBash(host, "echo deferred");
    // Nothing durable yet — but streaming chunks already reached subscribers.
    expect(host.events).toHaveLength(0);
    expect(persisted).toHaveLength(0);
    expect(notified.some((e) => e.type === "user_bash_output")).toBe(true);
    expect(notified.some((e) => e.type === "user_bash")).toBe(false);
  });

  it("flush lands the deferred event in order", async () => {
    const { host, persisted, notified } = busyHost();
    await sessionRunUserBash(host, "echo flushme");
    flushUserBashDeferral(host);
    expect(host.events).toHaveLength(1);
    expect(persisted).toHaveLength(1);
    const durable = notified.filter((e) => e.type === "user_bash");
    expect(durable).toHaveLength(1);
    if (durable[0]!.type === "user_bash") {
      expect(durable[0]!.output.trim()).toBe("flushme");
    }
    // A second flush is a no-op.
    flushUserBashDeferral(host);
    expect(host.events).toHaveLength(1);
  });

  it("chunks and the durable event share the execution id", async () => {
    const { host, notified } = busyHost();
    await sessionRunUserBash(host, "echo correlate");
    flushUserBashDeferral(host);
    const chunk = notified.find((e) => e.type === "user_bash_output");
    const durable = notified.find((e) => e.type === "user_bash");
    expect(chunk).toBeDefined();
    expect(durable).toBeDefined();
    if (chunk?.type === "user_bash_output" && durable?.type === "user_bash") {
      expect(durable.id).toBe(chunk.id);
    }
  });
});

describe("abortUserBash", () => {
  it("kills a running command and records it cancelled", async () => {
    const host = {
      cwd: process.cwd(),
      config: {},
      events: [] as Event[],
      appendEvent: (e: Event) => {
        host.events.push(e);
      },
      turns: { isBusy: () => false },
      persistEvent: async () => {},
      notify: () => {},
    };
    const pending = sessionRunUserBash(host, 'node -e "setTimeout(() => {}, 30000)"');
    // Give the shell a beat to actually start before the kill lands.
    await new Promise((r) => setTimeout(r, 150));
    const killed = abortUserBash(host);
    expect(killed).toBe(1);
    const ev = await pending;
    if (ev.type === "user_bash") {
      expect(ev.cancelled).toBe(true);
    }
    // Nothing left running.
    expect(abortUserBash(host)).toBe(0);
  }, 10000);
});

describe("deferral self-flush", () => {
  it("flushes when the session event stream reports idle", async () => {
    const persisted: Event[] = [];
    const listeners: ((e: Event) => void)[] = [];
    const host = {
      cwd: process.cwd(),
      config: {},
      events: [] as Event[],
      appendEvent: (e: Event) => {
        host.events.push(e);
      },
      turns: { isBusy: () => true },
      persistEvent: async (e: Event) => {
        persisted.push(e);
      },
      notify: () => {},
      subscribe: (listener: (e: Event) => void) => {
        listeners.push(listener);
        return () => {
          const i = listeners.indexOf(listener);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
    };
    await sessionRunUserBash(host, "echo self-flush");
    expect(host.events).toHaveLength(0);
    expect(listeners).toHaveLength(1);
    // Turn ends: the idle status event triggers the flush and unhooks.
    for (const l of [...listeners]) l({ type: "status", status: "idle" } as Event);
    expect(host.events).toHaveLength(1);
    expect(persisted).toHaveLength(1);
    expect(listeners).toHaveLength(0);
  });
});

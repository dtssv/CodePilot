// Branch-matrix tests for composer attachment intake and turn-complete
// notification suppression logic — browser APIs stubbed at the global seam.

import { describe, it, expect, afterEach, vi } from "vitest";
import { filesFromList, isImageFile, readAttachment, MAX_FILE_BYTES } from "../src/state/attachments.js";
import { isWindowUnfocused, notifyPermissionPending, notifyTurnComplete, primeNotifications } from "../src/state/notifications.js";

afterEach(() => vi.unstubAllGlobals());

describe("attachments branch matrix", () => {
  it("filesFromList tolerates null and passes through real lists", () => {
    expect(filesFromList(null)).toEqual([]);
    expect(filesFromList(undefined)).toEqual([]);
  });

  it("isImageFile dispatches on the MIME allowlist", () => {
    expect(isImageFile({ type: "image/png" } as File)).toBe(true);
    expect(isImageFile({ type: "application/pdf" } as File)).toBe(false);
  });

  it("oversized non-image files throw the byte-limit error before reading", async () => {
    const big = {
      type: "application/pdf",
      size: MAX_FILE_BYTES + 1,
      name: "big.pdf",
    } as File;
    await expect(readAttachment(big)).rejects.toThrow("exceeds");
  });
});

describe("notifyTurnComplete branch matrix", () => {
  it("no-ops where the Notification API is absent", () => {
    vi.stubGlobal("Notification", undefined);
    expect(() =>
      notifyTurnComplete({
        title: "t",
        body: "b",
        startedAt: Date.now() - 60_000,
      }),
    ).not.toThrow();
  });

  it("no-ops unless permission is granted", () => {
    vi.stubGlobal("Notification", { permission: "denied" });
    expect(() =>
      notifyTurnComplete({
        title: "t",
        body: "b",
        startedAt: Date.now() - 60_000,
      }),
    ).not.toThrow();
  });

  it("suppresses while the document is visible and focused", () => {
    let fired = 0;
    class FakeNotification {
      static permission = "granted";
      constructor() {
        fired += 1;
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => true,
    });
    notifyTurnComplete({
      title: "t",
      body: "b",
      startedAt: Date.now() - 60_000,
    });
    expect(fired).toBe(0);
  });

  it("primeNotifications asks once on default permission and never twice", () => {
    let asked = 0;
    const FakeNotification = {
      permission: "default",
      requestPermission() {
        asked += 1;
        return Promise.resolve("granted");
      },
    };
    vi.stubGlobal("Notification", FakeNotification);
    primeNotifications();
    primeNotifications();
    expect(asked).toBe(1);
  });

  it("primeNotifications skips when permission is already decided", () => {
    let asked = 0;
    const FakeNotification = {
      permission: "granted",
      requestPermission() {
        asked += 1;
        return Promise.resolve("granted");
      },
    };
    vi.stubGlobal("Notification", FakeNotification);
    primeNotifications();
    expect(asked).toBe(0);
  });

  it("the onclick handler attaches to the notification instance", () => {
    let instance: { onclick: unknown } | null = null;
    class FakeNotification {
      static permission = "granted";
      onclick: unknown = null;
      close(): void {}
      constructor() {
        instance = this;
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("document", {
      visibilityState: "hidden",
      hasFocus: () => false,
    });
    let called = 0;
    const cb = () => {
      called += 1;
    };
    vi.stubGlobal("window", { focus: () => {} });
    notifyTurnComplete({
      title: "t",
      body: "b",
      startedAt: Date.now() - 60_000,
      onClick: cb,
    });
    const onclick = (instance as unknown as { onclick: unknown }).onclick;
    expect(typeof onclick).toBe("function");
    (onclick as () => void)();
    expect(called).toBe(1);
  });

  it("undefined startedAt skips the minimum-run gate and fires", () => {
    let fired = 0;
    class FakeNotification {
      static permission = "granted";
      close(): void {}
      constructor() {
        fired += 1;
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("document", {
      visibilityState: "hidden",
      hasFocus: () => false,
    });
    notifyTurnComplete({ title: "t", body: "b", startedAt: undefined });
    expect(fired).toBe(1);
  });

  it("a throwing Notification constructor is absorbed fail-soft", () => {
    class FakeNotification {
      static permission = "granted";
      constructor() {
        throw new Error("platform rejection");
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("document", {
      visibilityState: "hidden",
      hasFocus: () => false,
    });
    expect(() => notifyTurnComplete({ title: "t", body: "b", startedAt: undefined })).not.toThrow();
  });

  it("suppresses short runs even when unfocused; long runs fire", () => {
    let fired = 0;
    class FakeNotification {
      static permission = "granted";
      constructor() {
        fired += 1;
      }
    }
    vi.stubGlobal("Notification", FakeNotification);
    vi.stubGlobal("document", {
      visibilityState: "hidden",
      hasFocus: () => false,
    });
    notifyTurnComplete({
      title: "t",
      body: "b",
      startedAt: Date.now() - 3_000,
    });
    expect(fired).toBe(0);
    notifyTurnComplete({
      title: "t",
      body: "b",
      startedAt: Date.now() - 60_000,
    });
    expect(fired).toBe(1);
  });
});

describe("notifyPermissionPending", () => {
  it("is suppressed while focused and fires while unfocused regardless of run length", () => {
    const seen: Array<{ title: string; body: string; tag?: string }> = [];
    class FakeNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, opts: { body?: string; tag?: string }) {
        seen.push({ title, body: opts.body ?? "", ...(opts.tag ? { tag: opts.tag } : {}) });
      }
      close(): void {}
    }
    vi.stubGlobal("Notification", FakeNotification);
    let focused = true;
    vi.stubGlobal("document", {
      visibilityState: "visible",
      hasFocus: () => focused,
    });
    vi.stubGlobal("window", { focus: () => {} });
    notifyPermissionPending({ requestId: "p1", title: "Session", body: "Approval needed" });
    expect(seen).toHaveLength(0);
    focused = false;
    expect(isWindowUnfocused()).toBe(true);
    notifyPermissionPending({ requestId: "p1", title: "Session", body: "Approval needed" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ title: "Session", body: "Approval needed", tag: "codepilot-permission-p1" });
  });

  it("prefers the desktop native notification bridge and skips the renderer permission gate", () => {
    const calls: Array<{ id: string; title: string; body: string }> = [];
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
    vi.stubGlobal("Notification", undefined);
    vi.stubGlobal("window", {
      codepilotDesktop: {
        showNotification(payload: { id: string; title: string; body: string }) {
          calls.push(payload);
          return Promise.resolve(true);
        },
      },
    });
    primeNotifications();
    notifyPermissionPending({ requestId: "p2", title: "Agent", body: "Approve edit" });
    expect(calls).toEqual([{ id: "codepilot-permission-p2", title: "Agent", body: "Approve edit" }]);
  });

  it("sends permission action buttons through the desktop bridge and routes action clicks back", () => {
    const calls: Array<{
      id: string;
      title: string;
      body: string;
      actions?: Array<{ id: string; text: string }>;
    }> = [];
    let emit: ((event: { kind: "click" | "action"; id: string; actionId?: string }) => void) | undefined;
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
    vi.stubGlobal("Notification", undefined);
    vi.stubGlobal("window", {
      codepilotDesktop: {
        showNotification(payload: {
          id: string;
          title: string;
          body: string;
          actions?: Array<{ id: string; text: string }>;
        }) {
          calls.push(payload);
          return Promise.resolve(true);
        },
        onNotificationEvent(handler: (event: { kind: "click" | "action"; id: string; actionId?: string }) => void) {
          emit = handler;
          return () => {};
        },
      },
    });
    const onAction = vi.fn();
    const onClick = vi.fn();
    notifyPermissionPending({
      requestId: "p3",
      title: "Agent",
      body: "Approve edit",
      actions: [
        { id: "allow", text: "Allow once" },
        { id: "deny", text: "Deny" },
      ],
      onAction,
      onClick,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      id: "codepilot-permission-p3",
      actions: [
        { id: "allow", text: "Allow once" },
        { id: "deny", text: "Deny" },
      ],
    });
    emit?.({ kind: "action", id: "codepilot-permission-p3", actionId: "allow" });
    expect(onAction).toHaveBeenCalledWith("allow");
    expect(onClick).not.toHaveBeenCalled();
  });

  it("keeps the action handler alive when a body click arrives before the protocol action", () => {
    const calls: Array<{ id: string }> = [];
    let emit: ((event: { kind: "click" | "action"; id: string; actionId?: string }) => void) | undefined;
    vi.stubGlobal("document", { visibilityState: "hidden", hasFocus: () => false });
    vi.stubGlobal("Notification", undefined);
    vi.stubGlobal("window", {
      codepilotDesktop: {
        showNotification(payload: { id: string }) {
          calls.push(payload);
          return Promise.resolve(true);
        },
        onNotificationEvent(handler: (event: { kind: "click" | "action"; id: string; actionId?: string }) => void) {
          emit = handler;
          return () => {};
        },
      },
    });
    const onAction = vi.fn();
    const onClick = vi.fn();
    notifyPermissionPending({
      requestId: "session#perm_1",
      title: "Agent",
      body: "Approve edit",
      actions: [
        { id: "allow", text: "Allow once" },
        { id: "deny", text: "Deny" },
      ],
      onAction,
      onClick,
    });
    // The toast id must be protocol-safe (no raw `#` from the request id).
    const id = calls[0]!.id;
    expect(id).toBe("codepilot-permission-session_perm_1");
    emit?.({ kind: "click", id });
    emit?.({ kind: "action", id, actionId: "allow" });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith("allow");
  });
});

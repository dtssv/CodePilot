import { beforeEach, describe, expect, test } from "vitest";
import { BrowserHostController } from "../src/browser/controller.js";
import { executeBrowserHostCommand, resetBrowserHostAttachments } from "../src/browser/hostClient.js";
import type { WebviewLike } from "../src/browser/host.js";

function fakeWebview(): WebviewLike {
  return {
    src: "about:blank",
    executeJavaScript: async () => null,
    sendInputEvent: () => {},
    capturePage: async () => ({ toPNG: () => new Uint8Array([1]) }),
    addEventListener: () => {},
    remove: () => {},
  };
}

function fakeTransport() {
  const requests: Array<{ method: string; params: unknown }> = [];
  return {
    requests,
    transport: {
      request: async (method: string, params: unknown) => {
        requests.push({ method, params });
        return {};
      },
      notify: () => {},
    },
  };
}

function fakeContainers() {
  const children = new Map<string, unknown[]>();
  return {
    children,
    containerForSession: (sessionId: string) => ({
      appendChild: (child: unknown) => {
        const list = children.get(sessionId) ?? [];
        list.push(child);
        children.set(sessionId, list);
        return child;
      },
    }),
  };
}

function attachmentIdFor(requests: Array<{ method: string; params: unknown }>, sessionId: string): string {
  const hit = requests.find((r) => r.method === "browserHost/attach" && (r.params as { sessionId?: string }).sessionId === sessionId);
  if (!hit) throw new Error(`no browserHost/attach request for ${sessionId}`);
  return (hit.params as { attachmentId: string }).attachmentId;
}

describe("BrowserHostController", () => {
  beforeEach(() => {
    resetBrowserHostAttachments();
  });

  test("attaching a session handshakes and creates webviews in that session's container", async () => {
    const { transport, requests } = fakeTransport();
    const containers = fakeContainers();
    const controller = new BrowserHostController({
      transport,
      containerForSession: containers.containerForSession,
      createWebviewElement: () => fakeWebview(),
    });
    await controller.attachSession("s1");
    expect(requests.some((r) => r.method === "browserHost/attach")).toBe(true);
    await executeBrowserHostCommand({
      attachmentId: attachmentIdFor(requests, "s1"),
      command: { kind: "openTab", tabId: "t1", url: "http://x/" },
    });
    expect(containers.children.get("s1")?.length).toBe(1);
    controller.dispose();
  });

  test("attaching another session keeps the first attachment alive and isolates containers", async () => {
    const { transport, requests } = fakeTransport();
    const containers = fakeContainers();
    const controller = new BrowserHostController({
      transport,
      containerForSession: containers.containerForSession,
      createWebviewElement: () => fakeWebview(),
    });
    await controller.attachSession("s1");
    await controller.attachSession("s2");
    const attaches = requests.filter((r) => r.method === "browserHost/attach");
    expect(attaches.length).toBe(2);
    expect(controller.attachedSessions().sort()).toEqual(["s1", "s2"]);
    const s1Attachment = attachmentIdFor(requests, "s1");
    const s2Attachment = attachmentIdFor(requests, "s2");
    await executeBrowserHostCommand({ attachmentId: s1Attachment, command: { kind: "openTab", tabId: "t1", url: "http://one/" } });
    await executeBrowserHostCommand({ attachmentId: s2Attachment, command: { kind: "openTab", tabId: "t2", url: "http://two/" } });
    // s1 still works after s2 attached: switching sessions never detaches the
    // background browser host.
    await executeBrowserHostCommand({ attachmentId: s1Attachment, command: { kind: "openTab", tabId: "t3", url: "http://three/" } });
    expect(containers.children.get("s1")?.length).toBe(2);
    expect(containers.children.get("s2")?.length).toBe(1);
    controller.dispose();
  });

  test("re-attaching the same session is a no-op", async () => {
    const { transport, requests } = fakeTransport();
    const containers = fakeContainers();
    const controller = new BrowserHostController({
      transport,
      containerForSession: containers.containerForSession,
      createWebviewElement: () => fakeWebview(),
    });
    await controller.attachSession("s1");
    await controller.attachSession("s1");
    expect(requests.filter((r) => r.method === "browserHost/attach").length).toBe(1);
    controller.dispose();
  });

  test("attach failure leaves the controller clean for a later retry", async () => {
    const { transport } = fakeTransport();
    const containers = fakeContainers();
    transport.request = async () => {
      throw new Error("daemon refused");
    };
    const controller = new BrowserHostController({
      transport,
      containerForSession: containers.containerForSession,
      createWebviewElement: () => fakeWebview(),
    });
    await controller.attachSession("s1");
    expect(controller.isAttached("s1")).toBe(false);
    controller.dispose();
  });

  test("stopping one session leaves other session attachments intact", async () => {
    const { transport, requests } = fakeTransport();
    const containers = fakeContainers();
    const controller = new BrowserHostController({
      transport,
      containerForSession: containers.containerForSession,
      createWebviewElement: () => fakeWebview(),
    });
    await controller.attachSession("s1");
    await controller.attachSession("s2");
    controller.stop("s1");
    expect(controller.isAttached("s1")).toBe(false);
    expect(controller.isAttached("s2")).toBe(true);
    // A stopped session no longer routes daemon commands, matching the
    // explicit revocation contract.
    const s1Attachment = attachmentIdFor(requests, "s1");
    await expect(executeBrowserHostCommand({ attachmentId: s1Attachment, command: { kind: "openTab", tabId: "t1" } })).rejects.toThrow(
      /unknown browser host attachment/,
    );
    // The other session keeps working.
    const s2Attachment = attachmentIdFor(requests, "s2");
    await executeBrowserHostCommand({ attachmentId: s2Attachment, command: { kind: "openTab", tabId: "t2" } });
    expect(containers.children.get("s2")?.length).toBe(1);
    controller.dispose();
  });

  test("dispose detaches every attached session", async () => {
    const { transport } = fakeTransport();
    const containers = fakeContainers();
    const controller = new BrowserHostController({
      transport,
      containerForSession: containers.containerForSession,
      createWebviewElement: () => fakeWebview(),
    });
    await controller.attachSession("s1");
    await controller.attachSession("s2");
    controller.dispose();
    expect(controller.attachedSessions()).toEqual([]);
  });
});

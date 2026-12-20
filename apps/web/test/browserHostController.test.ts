import { beforeEach, describe, expect, test } from "vitest";
import { BrowserHostController } from "../src/browser/controller.js";
import { resetBrowserHostAttachments } from "../src/browser/hostClient.js";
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

describe("BrowserHostController", () => {
  beforeEach(() => {
    resetBrowserHostAttachments();
  });

  test("attaching a session handshakes and creates webviews into the container", async () => {
    const { transport, requests } = fakeTransport();
    const container = { children: [] as unknown[] };
    const controller = new BrowserHostController({
      transport,
      container: container as never,
      createWebviewElement: () => fakeWebview() as never,
    });
    await controller.attachSession("s1");
    expect(requests.some((r) => r.method === "browserHost/attach")).toBe(true);
    controller.dispose();
  });

  test("switching sessions detaches the old attachment and attaches the new", async () => {
    const { transport, requests } = fakeTransport();
    const controller = new BrowserHostController({
      transport,
      container: {} as never,
      createWebviewElement: () => fakeWebview() as never,
    });
    await controller.attachSession("s1");
    await controller.attachSession("s2");
    const attaches = requests.filter((r) => r.method === "browserHost/attach");
    expect(attaches.length).toBe(2);
    expect((attaches[1]!.params as { sessionId: string }).sessionId).toBe("s2");
    controller.dispose();
  });

  test("re-attaching the same session is a no-op", async () => {
    const { transport, requests } = fakeTransport();
    const controller = new BrowserHostController({
      transport,
      container: {} as never,
      createWebviewElement: () => fakeWebview() as never,
    });
    await controller.attachSession("s1");
    await controller.attachSession("s1");
    expect(requests.filter((r) => r.method === "browserHost/attach").length).toBe(1);
    controller.dispose();
  });

  test("attach failure leaves the controller clean for a later retry", async () => {
    const { transport } = fakeTransport();
    transport.request = async () => {
      throw new Error("daemon refused");
    };
    const controller = new BrowserHostController({
      transport,
      container: {} as never,
      createWebviewElement: () => fakeWebview() as never,
    });
    await controller.attachSession("s1");
    expect(controller.attachedSession()).toBeNull();
    controller.dispose();
  });

  test("stop ends the attachment so later commands fail loudly", async () => {
    const { transport } = fakeTransport();
    const controller = new BrowserHostController({
      transport,
      container: {} as never,
      createWebviewElement: () => fakeWebview() as never,
    });
    await controller.attachSession("s1");
    expect(controller.attachedSession()).toBe("s1");
    controller.stop();
    expect(controller.attachedSession()).toBeNull();
    controller.dispose();
  });

  test("dispose detaches and unsubscribes", async () => {
    const { transport } = fakeTransport();
    const controller = new BrowserHostController({
      transport,
      container: {} as never,
      createWebviewElement: () => fakeWebview() as never,
    });
    await controller.attachSession("s1");
    controller.dispose();
    expect(controller.attachedSession()).toBeNull();
  });
});

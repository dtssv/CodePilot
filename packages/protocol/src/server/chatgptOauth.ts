// Process-wide ChatGPT browser-PKCE sign-in host. The flow starts a loopback
// callback listener on the daemon, surfaces the authorization URL through the
// status snapshot, and can also accept a pasted callback URL when the browser
// cannot reach the loopback listener. Persistence mirrors the device flows:
// the OAuth bundle is stored before the access token lands in the provider
// preset, and sign-out removes both.
import { loadOrCreateDeviceId, loginChatGpt, saveChatGptCredential } from "@codepilot/core";
import type { ChatGptAuthSnapshot } from "./wireTypes.js";

interface Entry extends ChatGptAuthSnapshot {
  controller?: AbortController | undefined;
  resolveManual?: ((input: string) => void) | undefined;
  running?: Promise<void> | undefined;
}

let entry: Entry = { state: "idle" };

function snapshotOf(e: Entry): ChatGptAuthSnapshot {
  const { state, url, error } = e;
  return {
    state,
    ...(url !== undefined ? { url } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function getChatGptAuthSnapshot(): ChatGptAuthSnapshot {
  return snapshotOf(entry);
}

interface StartChatGptAuthOptions {
  /** Persists the minted access token as the provider preset's apiKey. */
  onToken: (accessToken: string) => Promise<void>;
}

/** Begin the browser PKCE flow. Resolves once the flow is started; the URL
 * and terminal outcome are observed by polling `getChatGptAuthSnapshot`. */
export async function startChatGptAuth(opts: StartChatGptAuthOptions): Promise<ChatGptAuthSnapshot> {
  if (entry.state === "pending" && entry.running) return getChatGptAuthSnapshot();
  cancelChatGptAuth();
  const controller = new AbortController();
  let resolveManual: (input: string) => void = () => {};
  const manualCode = new Promise<string>((resolve) => {
    resolveManual = resolve;
  });
  const next: Entry = { state: "pending", controller, resolveManual };
  entry = next;
  next.running = (async () => {
    try {
      const credential = await loginChatGpt({
        deviceId: loadOrCreateDeviceId(),
        signal: controller.signal,
        manualCode,
        onAuthUrl: (url) => {
          if (entry === next) next.url = url;
        },
      });
      if (entry !== next) return;
      saveChatGptCredential(credential);
      await opts.onToken(credential.access);
      if (entry !== next) return;
      entry = { state: "authorized" };
    } catch (err) {
      if (entry !== next) return;
      entry = controller.signal.aborted
        ? { state: "idle" }
        : {
            state: "error",
            error: err instanceof Error ? err.message : String(err),
          };
    }
  })();
  void next.running;
  return getChatGptAuthSnapshot();
}

export function submitChatGptAuthInput(input: string): ChatGptAuthSnapshot {
  if (entry.state !== "pending") return getChatGptAuthSnapshot();
  const resolve = entry.resolveManual;
  entry.resolveManual = undefined;
  resolve?.(input);
  return getChatGptAuthSnapshot();
}

export function cancelChatGptAuth(): ChatGptAuthSnapshot {
  const prev = entry;
  entry = { state: "idle" };
  try {
    prev.controller?.abort();
  } catch {
    /* already gone */
  }
  return getChatGptAuthSnapshot();
}

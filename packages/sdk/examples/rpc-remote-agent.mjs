// Minimal external consumer: drive a CodePilot daemon over the typed RPC SDK.
//
// Prereq: a daemon is serving (`codepilot serve --daemon` or any packaged
// host). The serve info lives in ~/.codepilot/serve.json — read the ws url
// and token from there, or pass CODEPILOT_WS_URL / CODEPILOT_WS_TOKEN.
//
// Run: node packages/sdk/examples/rpc-remote-agent.mjs "fix the failing test"

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RpcClient } from "@codepilot/sdk";

const prompt = process.argv[2] ?? "hello";

function serveInfo() {
  if (process.env.CODEPILOT_WS_URL) {
    return { url: process.env.CODEPILOT_WS_URL, token: process.env.CODEPILOT_WS_TOKEN };
  }
  const info = JSON.parse(readFileSync(join(homedir(), ".codepilot", "serve.json"), "utf8"));
  return { url: info.wsUrl ?? info.url, token: info.token };
}

const { url, token } = serveInfo();

const client = await RpcClient.connect({
  url,
  token,
  clientInfo: { name: "rpc-example", version: "1" },
  // Unattended default: permissions are declined. This example is interactive
  // in spirit, so auto-approve once — real integrations decide per request.
  onPermissionRequest: () => ({ decision: "once" }),
});

const { sessionId } = await client.sessionNew({});
console.log("session:", sessionId);

client.onSessionEvent(sessionId, (event) => {
  const e = /** @type {{type?:string}} */ (event);
  if (e.type === "text") process.stdout.write(/** @type {any} */ (event).text ?? "");
  if (e.type === "status") console.error(`\n[status] ${/** @type {any} */ (event).status}`);
});

await client.promptSend({ sessionId, text: prompt });

// Wait for idle: poll events-since as the portable fallback any client can
// use even when push notifications are not wired.
for (;;) {
  await new Promise((r) => setTimeout(r, 1000));
  const { events } = await client.sessionEventsSince({ sessionId, since: -1 });
  const last = events[events.length - 1];
  if (last?.type === "status" && last.status === "idle") break;
}
client.close();

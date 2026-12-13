const { decryptSecret } = await import("/Users/zyf/workspace/java/CodePilot/packages/core/dist/config/secretCrypto.js");
import { readFileSync } from "node:fs";
const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const key = await decryptSecret(spec.endpoint.apiKey);
process.env.HTTPS_PROXY = "http://127.0.0.1:7897";
process.env.HTTP_PROXY = "http://127.0.0.1:7897";
const { ProxyAgent, fetch } = await import("undici");
const r = await fetch(spec.endpoint.baseURL.replace(/\/$/,"") + "/chat/completions", {
  method: "POST",
  dispatcher: new ProxyAgent("http://127.0.0.1:7897"),
  headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
  body: JSON.stringify({ model: spec.endpoint.model, messages: [{ role: "user", content: "hi" }], max_tokens: 4 }),
});
console.log("via-proxy status:", r.status);
console.log("body:", (await r.text()).slice(0, 160));
process.exit(0);

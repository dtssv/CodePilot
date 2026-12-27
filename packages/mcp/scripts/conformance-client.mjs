#!/usr/bin/env node
// Harness for @modelcontextprotocol/conformance client scenarios.
// The runner appends the test server URL and sets MCP_CONFORMANCE_SCENARIO.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpHttpClient } from "../dist/mcpHttp.js";
import { elicitationToAsk } from "../dist/mcpElicitation.js";

const url = process.argv[process.argv.length - 1];
const scenario = process.env.MCP_CONFORMANCE_SCENARIO ?? "";
const protocolVersion = process.env.MCP_CONFORMANCE_PROTOCOL_VERSION ?? "";
const context = parseContext(process.env.MCP_CONFORMANCE_CONTEXT);

if (!url || !url.startsWith("http")) {
  console.error("usage: conformance-client.mjs <server-url>");
  process.exit(2);
}

const CIMD_CLIENT_ID = "https://conformance-test.local/client-metadata.json";
const cwd = mkdtempSync(join(tmpdir(), "mcp-conformance-"));

const client = new McpHttpClient(
  "conformance",
  {
    type: "http",
    url,
    ...(protocolVersion === "2026-07-28" ? { protocol: "2026-07-28" } : {}),
    ...(typeof context.client_id === "string"
      ? {
          oauthClientId: context.client_id,
          ...(typeof context.client_secret === "string" ? { oauthClientSecret: context.client_secret } : {}),
        }
      : {}),
    ...(scenario === "auth/basic-cimd" ? { oauthClientMetadataUrl: CIMD_CLIENT_ID } : {}),
  },
  {
    cwd,
    openAuthUrl: async (_server, authorizationUrl) => {
      await followAuthorization(authorizationUrl);
    },
  },
);

if (protocolVersion && protocolVersion !== "2026-07-28") {
  client.setOfferedProtocolVersion?.(protocolVersion);
}

client.setClientReverseRequests(true);
client.setClientRoots?.([]);
client.setServerRequestHandler(async (_server, method, params) => {
  if (method !== "elicitation/create") throw new Error("method not found");
  const ask = elicitationToAsk("conformance", params);
  const answers = {};
  for (const q of ask.request.questions) {
    if (q.options?.some((o) => o.label === "Accept")) answers[q.id] = "Accept";
    else if (q.id === "__intro__") answers[q.id] = "ok";
    else if (q.options?.[0]) answers[q.id] = q.options[0].label;
    else if (q.id === "confirmed") answers[q.id] = "true";
  }
  return ask.toResult(answers);
});

try {
  await client.start();
  const tools = client.listTools();
  if (scenario === "tools_call" || scenario === "") {
    const add = tools.find((t) => t.name === "add_numbers") ?? tools[0];
    if (add) await client.invokeTool({ name: add.name, arguments: { a: 2, b: 3 } });
  } else if (scenario.includes("elicitation") || scenario === "sep-2322-client-request-state") {
    const named = Array.isArray(context.toolCalls) ? context.toolCalls : null;
    if (named) {
      for (const call of named) {
        await client.invokeTool({ name: call.name, arguments: call.arguments ?? {} });
      }
    } else {
      for (const tool of tools) {
        await client.invokeTool({ name: tool.name, arguments: {} }).catch(() => undefined);
      }
    }
  } else if (scenario === "sse-retry") {
    const tool = tools[0];
    if (tool) await client.invokeTool({ name: tool.name, arguments: {} });
  } else if (scenario === "json-schema-2020-12-preservation") {
    const focal = tools.find((t) => t.name === "json_schema_2020_12_tool");
    if (focal) {
      await client.invokeTool({
        name: "json_schema_echo",
        arguments: { schema: focal.inputSchema },
      });
    }
  } else if (Array.isArray(context.toolCalls)) {
    for (const call of context.toolCalls) {
      await client.invokeTool({ name: call.name, arguments: call.arguments ?? {} });
    }
  } else if (tools.length > 0 && scenario !== "initialize" && scenario !== "request-metadata") {
    for (const tool of tools) {
      await client.invokeTool({ name: tool.name, arguments: defaultArgs(tool) }).catch(() => undefined);
    }
  }
} catch (err) {
  if (!scenarioAllowsClientError(scenario)) {
    console.error(err);
    process.exitCode = 1;
  }
} finally {
  await client.stop().catch(() => undefined);
}
process.exit(process.exitCode ?? 0);

function parseContext(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function scenarioAllowsClientError(name) {
  return (
    name === "auth/scope-retry-limit" ||
    name.startsWith("auth/iss-") ||
    name === "auth/metadata-issuer-mismatch" ||
    name === "auth/resource-mismatch"
  );
}

function defaultArgs(tool) {
  const props = tool.inputSchema?.properties;
  if (!props || typeof props !== "object") return {};
  const args = {};
  for (const [key, schema] of Object.entries(props)) {
    if (!schema || typeof schema !== "object") continue;
    if (schema.default !== undefined) args[key] = schema.default;
  }
  return args;
}

async function followAuthorization(authorizationUrl) {
  const res = await fetch(authorizationUrl, { redirect: "manual" });
  const location = res.headers.get("location");
  if (location) await fetch(location, { redirect: "manual" }).catch(() => undefined);
}

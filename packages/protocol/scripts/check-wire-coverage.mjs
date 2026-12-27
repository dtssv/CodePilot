#!/usr/bin/env node
/**
 * Wire contract coverage gate.
 *
 * Proves that every registered RPC method has runtime request + response
 * schemas, every core event tag has a concrete event schema, and the
 * generated client covers every request method with no untyped leftovers.
 * Also verifies the committed JSON schema exports the same method/event set.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  METHOD_PARAM_SCHEMAS,
  METHOD_RESULT_SCHEMAS,
  EVENT_SCHEMAS,
  REVERSE_REQUEST_PARAM_SCHEMAS,
  REVERSE_REQUEST_RESULT_SCHEMAS,
  SERVER_NOTIFICATION_PARAM_SCHEMAS,
  CLIENT_NOTIFICATION_PARAM_SCHEMAS,
} from "../dist/server/wireSchemas.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(pkgRoot, "..", "..");
const serverDir = join(pkgRoot, "src", "server");
const serverFiles = [join(pkgRoot, "src", "server.ts"), ...readdirSync(serverDir).filter((f) => /Methods\.ts$/.test(f)).sort().map((f) => join(serverDir, f))];

function scanRegistrations() {
  const requests = [];
  const notifications = [];
  for (const file of serverFiles) {
    const src = readFileSync(file, "utf8");
    const re = /(peer\.onRequest|registerMethod|peer\.onNotification)/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const kind = m[1];
      let i = m.index + m[0].length;
      if (src[i] !== "<") continue;
      let depth = 1;
      i++;
      let generics = "";
      while (i < src.length && depth > 0) {
        const ch = src[i];
        if (ch === "<") depth++;
        else if (ch === ">") depth--;
        if (depth > 0) generics += ch;
        i++;
      }
      const rest = src.slice(i, i + 250);
      const mm = rest.match(/^\s*\(\s*(?:peer\s*,\s*)?"([^"]+)"/);
      if (!mm) continue;
      const name = mm[1];
      if (kind === "peer.onNotification") notifications.push(name);
      else requests.push(name);
    }
  }
  return {
    requests: [...new Set(requests)].sort(),
    notifications: [...new Set(notifications)].sort(),
  };
}

const { requests, notifications } = scanRegistrations();
const allRegistered = [...new Set([...requests, ...notifications])].sort();
const paramKeys = Object.keys(METHOD_PARAM_SCHEMAS).sort();
const resultKeys = Object.keys(METHOD_RESULT_SCHEMAS).sort();

const failures = [];
for (const method of allRegistered) {
  if (!paramKeys.includes(method)) failures.push(`registered method missing params schema: ${method}`);
  if (!resultKeys.includes(method)) failures.push(`registered method missing result schema: ${method}`);
}
for (const key of paramKeys) {
  if (!allRegistered.includes(key)) failures.push(`orphan params schema (no registration): ${key}`);
}
for (const key of resultKeys) {
  if (!allRegistered.includes(key)) failures.push(`orphan result schema (no registration): ${key}`);
}

const coreEventTags = new Set();
for (const file of ["events.ts", "eventParts.ts", "usage.ts"]) {
  const src = readFileSync(join(root, "packages", "contracts", "src", file), "utf8");
  for (const m of src.matchAll(/type: "([a-z_]+)"/g)) coreEventTags.add(m[1]);
}
const eventKeys = Object.keys(EVENT_SCHEMAS).sort();
for (const tag of [...coreEventTags].sort()) {
  if (!eventKeys.includes(tag)) failures.push(`core event tag missing schema: ${tag}`);
}
for (const tag of eventKeys) {
  if (!coreEventTags.has(tag)) failures.push(`event schema has no core event tag: ${tag}`);
  const schema = EVENT_SCHEMAS[tag];
  const typeName = schema?._def?.typeName;
  if (typeName !== "ZodObject") failures.push(`event schema is not an object schema: ${tag} (${typeName})`);
  if (typeName === "ZodObject") {
    const shape = schema._def.shape();
    const typeField = shape?.type?._def;
    const literal = typeField?.value;
    if (literal !== tag) failures.push(`event schema discriminator mismatch: ${tag} (got ${String(literal)})`);
  }
}
for (const [method, schema] of Object.entries(METHOD_RESULT_SCHEMAS)) {
  if (schema?._def?.typeName === "ZodCustom") failures.push(`method result schema is a bare z.custom: ${method}`);
}


// Outbound server notifications and reverse requests must also be covered.
const notifyFiles = [
  join(pkgRoot, "src", "server.ts"),
  ...readdirSync(serverDir)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => join(serverDir, f)),
];
const serverNotifyMethods = new Set();
const reverseRequestMethods = new Set();
for (const file of notifyFiles) {
  const src = readFileSync(file, "utf8");
  for (const m of src.matchAll(/\.notify(?:<[\s\S]*?>)?\(\s*"([^"]+)"/g)) serverNotifyMethods.add(m[1]);
  for (const m of src.matchAll(/\.notify(?:<[\s\S]*?>)?\(\s*([A-Za-z_$][\w$]*)\s*,/g)) {
    if (m[1] === "method" || m[1] === "kind") continue;
  }
  for (const m of src.matchAll(/\.request(?:<[\s\S]*?>)?\(\s*"((?:permission|question|diagnostics)\/request)"/g)) {
    reverseRequestMethods.add(m[1]);
  }
}
for (const method of [...serverNotifyMethods].sort()) {
  if (!SERVER_NOTIFICATION_PARAM_SCHEMAS[method]) failures.push(`server notification missing schema: ${method}`);
}
for (const method of [...reverseRequestMethods].sort()) {
  if (!REVERSE_REQUEST_PARAM_SCHEMAS[method]) failures.push(`reverse request missing params schema: ${method}`);
  if (!REVERSE_REQUEST_RESULT_SCHEMAS[method]) failures.push(`reverse request missing result schema: ${method}`);
}
for (const method of Object.keys(CLIENT_NOTIFICATION_PARAM_SCHEMAS)) {
  if (!notifications.includes(method)) failures.push(`client notification schema has no handler registration: ${method}`);
}

const generatedPath = join(pkgRoot, "src", "generated", "wireClient.ts");
if (!existsSync(generatedPath)) {
  failures.push("generated/wireClient.ts is missing");
} else {
  const generated = readFileSync(generatedPath, "utf8");
  for (const method of requests) {
    const field = method
      .replace(/[\/-]([a-zA-Z])/g, (_, c) => c.toUpperCase())
      .replace(/[^A-Za-z0-9_]/g, "");
    if (!new RegExp(`^  ${field}\\(`, "m").test(generated)) {
      failures.push(`generated client missing method: ${method} (${field})`);
    }
  }
  const untyped = generated.match(/UNTYPED_METHODS[^=]*=\s*(\[[\s\S]*?\]);/);
  if (!untyped) failures.push("generated client missing UNTYPED_METHODS");
  else {
    const list = JSON.parse(untyped[1]);
    if (list.length > 0) failures.push(`generated client has untyped methods: ${list.join(", ")}`);
  }
}

const schemaPath = join(pkgRoot, "schema", "wire.schema.json");
if (!existsSync(schemaPath)) {
  failures.push("schema/wire.schema.json is missing");
} else {
  const doc = JSON.parse(readFileSync(schemaPath, "utf8"));
  for (const method of allRegistered) {
    if (!doc.methods?.[method]) failures.push(`wire.schema.json missing method: ${method}`);
  }
  for (const tag of eventKeys) {
    if (!doc.events?.[tag]) failures.push(`wire.schema.json missing event: ${tag}`);
  }
}

if (failures.length > 0) {
  console.error(`wire coverage gate: ${failures.length} violation(s)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `wire coverage: clean (${requests.length} request methods, ${notifications.length} notifications, ${eventKeys.length} events, ${resultKeys.length} result schemas)`,
);

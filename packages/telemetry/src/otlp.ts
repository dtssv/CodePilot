// Shared OTLP/HTTP-JSON transport and attribute encoding for traces and
// metrics. Kept dependency-free deliberately: both exporters are small POST
// helpers over the collector's JSON mapping, not a vendored OTel SDK.

import { request } from "node:http";
import { request as requestHttps } from "node:https";

export function otlpAttributeScalar(value: unknown): unknown {
  return typeof value === "string"
    ? { stringValue: value }
    : typeof value === "number"
      ? Number.isSafeInteger(value)
        ? { intValue: String(value) }
        : { doubleValue: value }
      : { boolValue: value };
}

export function otlpAttributes(attrs: Record<string, unknown>): unknown[] {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: Array.isArray(value) ? { arrayValue: { values: value.map(otlpAttributeScalar) } } : otlpAttributeScalar(value),
  }));
}

export function postOtlpJson(endpoint: string, path: string, payload: unknown, errorLabel: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, endpoint);
    const body = JSON.stringify(payload);
    const headers = {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    };
    const req = url.protocol === "https:" ? requestHttps(url, { method: "POST", headers }) : request(url, { method: "POST", headers });
    req.on("response", (res) => {
      res.resume();
      if ((res.statusCode ?? 0) < 300) resolve();
      else reject(new Error(`${errorLabel} failed: ${res.statusCode}`));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

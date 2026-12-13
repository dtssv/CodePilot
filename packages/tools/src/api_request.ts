// api_request: raw HTTP for API composition — method/headers/body control and
// full status inspection, where web_fetch is GET-only and returns extracted
// page text. Network-tier permissioned per host exactly like web_fetch
// (NetworkTarget is method-aware: anything non-GET carries POST weight
// because uploads are the exfiltration-sensitive direction). Manual redirect
// chasing re-checks every hop so an approved host cannot 302 the request
// onto a host the user never granted; cross-host hops refuse loudly under
// domain approval, matching web_fetch's redirect posture.

import { z } from "zod";
import type { ToolDef, ToolResult } from "@codepilot/toolkernel/types.js";
import { resolveNetworkApproval, urlHost } from "@codepilot/permissions/networkDomains.js";
import { privateNetGate } from "./web_fetch.js";

const schema = z.object({
  url: z.string().url().describe("http(s) URL to request."),
  method: z
    .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"])
    .optional()
    .describe("HTTP method (default GET, or POST when a body is given)."),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe("Request headers as a name→value object."),
  body: z
    .string()
    .optional()
    .describe("Request body as a string (send JSON pre-serialized)."),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(120_000)
    .optional()
    .describe("Cap on the whole request chain in ms (default 30_000)."),
});

const MAX_REDIRECTS = 20;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TEXTUAL = /json|text|xml|html|x-www-form-urlencoded|javascript|csv|yaml/i;

/** Per-domain config gate, same semantics as web_fetch: blocklist always
 * wins; a non-empty allowlist refuses anything unlisted. */
function domainGate(url: string, cfg?: { allowedDomains?: string[]; blockedDomains?: string[] }): string | null {
  const host = urlHost(url);
  if (!host) return "could not parse a host from the URL";
  const hostMatches = (h: string, d: string): boolean => h === d || h.endsWith(`.${d}`);
  const blockedList = cfg?.blockedDomains ?? [];
  if (blockedList.some((d) => hostMatches(host, d))) return `domain "${host}" is on the configured blockedDomains list`;
  const allowed = cfg?.allowedDomains ?? [];
  if (allowed.length > 0 && !allowed.some((d) => hostMatches(host, d))) {
    return `domain "${host}" is not on the configured allowedDomains list`;
  }
  return null;
}

/** URL hygiene shared by the initial request and every redirect hop. */
function hygiene(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "unparseable URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `only http(s) URLs may be requested, not ${parsed.protocol}`;
  }
  // Credentials in the URL would slip a userinfo-bearing host past host rules.
  if (parsed.username || parsed.password) return "credentials in the URL are not allowed";
  return null;
}

interface ChainResult {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bodyText: string | null;
  bodyBase64: string | null;
  truncated: boolean;
  finalUrl: string;
  redirected: boolean;
}

export const apiRequestTool: ToolDef<typeof schema> = {
  name: "api_request",
  description:
    "Make a raw HTTP request (method/headers/body control, full status inspection) for API " +
    "composition — JSON APIs, webhooks, uploads. Prefer web_fetch for reading web pages. " +
    "The result is a JSON envelope: status, statusText, headers, bodyText (textual bodies) " +
    "or bodyBase64 (binary), truncated, finalUrl.",
  inputSchema: schema,
  permission: "network",
  networkTarget(input) {
    const host = urlHost(input.url) ?? "";
    const method = input.method ?? (input.body !== undefined ? "POST" : "GET");
    if (!host) return undefined;
    return {
      hosts: [host],
      kind: "fetch",
      method: method === "GET" || method === "HEAD" ? "GET" : "POST",
      pathname: new URL(input.url).pathname,
    };
  },
  async execute(input, ctx): Promise<ToolResult> {
    const bad = hygiene(input.url);
    if (bad) return { content: `api_request refused: ${bad}`, isError: true };
    const cfg = ctx.config?.webFetch;
    const blocked = domainGate(input.url, cfg);
    if (blocked) return { content: `api_request refused: ${blocked}`, isError: true };
    // DNS-resolution SSRF preflight, shared with web_fetch: private/local
    // destinations refuse unless the config opens them deliberately.
    const netBlock = await privateNetGate(input.url, ctx.config?.webFetch);
    if (netBlock) return { content: `api_request ${netBlock}`, isError: true };

    const method = input.method ?? (input.body !== undefined ? "POST" : "GET");
    const timeout = input.timeout_ms ?? 30_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    const onAbort = () => controller.abort();
    if (ctx.signal) {
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
    }
    // Under domain approval a cross-host redirect would carry the request —
    // method, headers and body included — onto a host the user never granted.
    const sameHostOnly = resolveNetworkApproval(ctx.config) === "ask";

    try {
      let target = input.url.split("#")[0]!;
      let currentMethod = method;
      let currentBody = input.body;
      let redirected = false;
      let res: Response | undefined;
      for (let hops = 0; ; hops++) {
        let attempt: Response;
        try {
          attempt = await fetch(target, {
            method: currentMethod,
            headers: input.headers,
            ...(currentBody !== undefined && currentMethod !== "GET" && currentMethod !== "HEAD"
              ? { body: currentBody }
              : {}),
            redirect: "manual",
            signal: controller.signal,
          });
        } catch (err) {
          return { content: `api_request failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        const location = attempt.headers.get("location");
        if (!REDIRECT_STATUSES.has(attempt.status) || location === null) {
          res = attempt;
          break;
        }
        if (hops >= MAX_REDIRECTS) {
          await attempt.body?.cancel().catch(() => undefined);
          return { content: `api_request refused: too many redirects (over ${MAX_REDIRECTS})`, isError: true };
        }
        const next = new URL(location, target);
        next.hash = "";
        const hopBad = hygiene(next.href);
        if (hopBad) {
          await attempt.body?.cancel().catch(() => undefined);
          return { content: `api_request refused: redirect hop ${hopBad}`, isError: true };
        }
        const hopBlocked = domainGate(next.href, cfg);
        if (hopBlocked) {
          await attempt.body?.cancel().catch(() => undefined);
          return { content: `api_request refused: redirect hop — ${hopBlocked}`, isError: true };
        }
        // A public host 302-ing into private space is the classic SSRF pivot —
        // every hop re-faces the preflight, not just the initial URL.
        const hopNet = await privateNetGate(next.href, cfg);
        if (hopNet) {
          await attempt.body?.cancel().catch(() => undefined);
          return { content: `api_request redirect hop — ${hopNet}`, isError: true };
        }
        if (sameHostOnly && urlHost(next.href) !== urlHost(target)) {
          await attempt.body?.cancel().catch(() => undefined);
          return {
            content:
              `api_request refused: cross-host redirect to ${urlHost(next.href)} — ` +
              "approve that host explicitly and request it directly",
            isError: true,
          };
        }
        redirected = true;
        // 303 (and 301/302 per universal browser truth) downgrade to GET and
        // drop the body; 307/308 preserve method and payload.
        if (attempt.status === 303 || ((attempt.status === 301 || attempt.status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        await attempt.body?.cancel().catch(() => undefined);
        target = next.href;
      }
      if (!res) return { content: "api_request failed: no response", isError: true };

      // Buffer with a hard cap — API bodies are text-dominated and scripts
      // parse them, but a misbehaving endpoint must not exhaust memory.
      const raw = new Uint8Array(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
      const truncated = raw.byteLength > MAX_BODY_BYTES;
      const bytes = truncated ? raw.slice(0, MAX_BODY_BYTES) : raw;
      const contentType = res.headers.get("content-type") ?? "";
      const textual = TEXTUAL.test(contentType) || contentType === "";
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      const envelope: ChainResult = {
        status: res.status,
        statusText: res.statusText,
        headers,
        bodyText: textual ? new TextDecoder().decode(bytes) : null,
        bodyBase64: textual ? null : Buffer.from(bytes).toString("base64"),
        truncated,
        finalUrl: target,
        redirected,
      };
      return { content: JSON.stringify(envelope), isError: false };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  },
};

import { describe, expect, it } from "vitest";
import {
  authorizationServerMetadataUrls,
  parseResourceMetadataHeader,
  parseWwwAuthenticateParam,
  protectedResourceMetadataUrls,
  selectRegistrationAuthMethod,
  selectTokenEndpointAuthMethod,
} from "../src/mcpOAuthAdapters.js";

describe("OAuth discovery URL construction", () => {
  it("prefers path-aware protected-resource metadata", () => {
    expect(protectedResourceMetadataUrls("http://localhost:9/mcp")).toEqual([
      "http://localhost:9/.well-known/oauth-protected-resource/mcp",
      "http://localhost:9/.well-known/oauth-protected-resource",
    ]);
  });

  it("lists RFC 8414 then OIDC metadata URLs for a root issuer", () => {
    expect(authorizationServerMetadataUrls("http://localhost:9")).toEqual([
      "http://localhost:9/.well-known/oauth-authorization-server",
      "http://localhost:9/.well-known/openid-configuration",
    ]);
  });

  it("inserts and appends well-known paths for an issuer with a path", () => {
    expect(authorizationServerMetadataUrls("http://localhost:9/tenant1")).toEqual([
      "http://localhost:9/.well-known/oauth-authorization-server/tenant1",
      "http://localhost:9/.well-known/openid-configuration/tenant1",
      "http://localhost:9/tenant1/.well-known/openid-configuration",
    ]);
  });
});

describe("WWW-Authenticate challenge parsing", () => {
  it("reads resource_metadata and scope from one Bearer challenge", () => {
    const header = 'Bearer error="invalid_token", scope="mcp:basic", resource_metadata="http://localhost:9/.well-known/oauth-protected-resource/mcp"';
    expect(parseResourceMetadataHeader(header)).toBe("http://localhost:9/.well-known/oauth-protected-resource/mcp");
    expect(parseWwwAuthenticateParam(header, "scope")).toBe("mcp:basic");
  });
});

describe("token endpoint auth selection", () => {
  it("registers as a public client when none is supported", () => {
    expect(selectRegistrationAuthMethod(["none", "client_secret_basic"])).toBe("none");
    expect(selectRegistrationAuthMethod(["client_secret_basic"])).toBe("client_secret_basic");
  });

  it("uses Basic when a secret is present and the server supports it", () => {
    expect(selectTokenEndpointAuthMethod(["client_secret_basic"], true)).toBe("client_secret_basic");
    expect(selectTokenEndpointAuthMethod(["client_secret_post"], true)).toBe("client_secret_post");
    expect(selectTokenEndpointAuthMethod(["none"], false)).toBe("none");
  });
});

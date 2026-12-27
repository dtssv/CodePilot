import { describe, expect, it } from "vitest";
import { hostsForNetworkApproval, isPackageRegistryHost } from "../src/packageRegistries.js";

describe("package registry approval set", () => {
  it("expands a refused registry host to the common package sources", () => {
    expect(isPackageRegistryHost("registry.npmjs.org")).toBe(true);
    const hosts = hostsForNetworkApproval(["registry.npmjs.org"]);
    expect(hosts).toContain("registry.npmjs.org");
    expect(hosts).toContain("files.pythonhosted.org");
    expect(hosts).toContain("proxy.golang.org");
  });

  it("leaves an ordinary host as itself", () => {
    expect(hostsForNetworkApproval(["docs.example.com"])).toEqual(["docs.example.com"]);
  });
});

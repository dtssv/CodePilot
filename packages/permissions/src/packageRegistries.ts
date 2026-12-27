// Hosts a package manager contacts for ordinary installs. A refusal of any
// one of them offers the whole set as a single approval, because an install
// that can reach the index but not the artifact host still fails.

export const PACKAGE_REGISTRY_HOSTS: readonly string[] = [
  "registry.npmjs.org",
  "registry.npmjs.com",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "gitlab.com",
  "crates.io",
  "static.crates.io",
  "index.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "rubygems.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "plugins.gradle.org",
];

const REGISTRY_SET = new Set(PACKAGE_REGISTRY_HOSTS);

export function isPackageRegistryHost(host: string): boolean {
  return REGISTRY_SET.has(host.trim().toLowerCase().replace(/\.$/, ""));
}

/** Refused hosts, plus the registry set when any refused host is a package source. */
export function hostsForNetworkApproval(refused: readonly string[]): string[] {
  const hosts = [...new Set(refused.map((h) => h.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean))];
  if (hosts.some((h) => isPackageRegistryHost(h))) {
    for (const host of PACKAGE_REGISTRY_HOSTS) {
      if (!hosts.includes(host)) hosts.push(host);
    }
  }
  return hosts;
}

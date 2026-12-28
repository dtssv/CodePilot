import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasTrustRequiringResources, isBroadFolder, projectTrust, setProjectTrust, trustStorePath } from "../src/projectTrust.js";
import { removeTempTree } from "./tempTree.js";

let root: string;
let home: string;
const policy = process.env.CODEPILOT_PROJECT_TRUST;

beforeEach(() => {
  delete process.env.CODEPILOT_PROJECT_TRUST;
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "cp-trust-")));
  home = join(root, "home");
  mkdirSync(join(home, ".codepilot"), { recursive: true });
});
afterEach(() => {
  if (policy === undefined) delete process.env.CODEPILOT_PROJECT_TRUST;
  else process.env.CODEPILOT_PROJECT_TRUST = policy;
  removeTempTree(root);
});

function project(name = "repo", file = "AGENTS.md"): string {
  const dir = join(root, name);
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), "{}");
  return dir;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "ignore",
  });
}

const trusted = (dir: string): boolean => projectTrust(dir, { homeDir: home }).trusted;

describe("deciding", () => {
  it("holds a project back until the user decides", () => {
    const dir = project();
    expect(projectTrust(dir, { homeDir: home })).toEqual({
      trusted: false,
      undecided: true,
      resourcesPresent: true,
    });
    setProjectTrust(dir, true, home);
    expect(projectTrust(dir, { homeDir: home })).toEqual({
      trusted: true,
      undecided: false,
      resourcesPresent: true,
    });
    setProjectTrust(dir, false, home);
    expect(projectTrust(dir, { homeDir: home })).toEqual({
      trusted: false,
      undecided: false,
      resourcesPresent: true,
    });
  });

  it("does not ask about a project that carries nothing to load", () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    expect(projectTrust(dir, { homeDir: home })).toEqual({
      trusted: false,
      undecided: false,
      resourcesPresent: false,
    });
  });

  it.each(["always", "never", "ask"] as const)("answers undecided projects with the policy %s", (value) => {
    const dir = project();
    writeFileSync(join(home, ".codepilot", "config.json"), JSON.stringify({ defaultProjectTrust: value }));
    const state = projectTrust(dir, { homeDir: home });
    expect([state.trusted, state.undecided]).toEqual([value === "always", value === "ask"]);
  });

  it("prefers a saved decision to any policy", () => {
    const dir = project();
    setProjectTrust(dir, false, home);
    process.env.CODEPILOT_PROJECT_TRUST = "always";
    expect(trusted(dir)).toBe(false);
  });

  it("takes no policy from the project itself", () => {
    const dir = project("repo", ".codepilot/config.json");
    writeFileSync(join(dir, ".codepilot", "config.json"), JSON.stringify({ defaultProjectTrust: "always" }));
    expect(trusted(dir)).toBe(false);
  });

  it("trusts nothing when the store is damaged", () => {
    const dir = project();
    setProjectTrust(dir, true, home);
    writeFileSync(trustStorePath(home), "{ not json");
    expect(trusted(dir)).toBe(false);
  });
});

describe("what a decision covers", () => {
  it("covers the repository when made in a subdirectory", () => {
    const dir = project();
    git(dir, "init", "-q");
    const sub = join(dir, "packages", "a");
    mkdirSync(sub, { recursive: true });
    setProjectTrust(sub, true, home);
    expect(trusted(dir)).toBe(true);
    expect(JSON.parse(readFileSync(trustStorePath(home), "utf-8"))).toEqual({
      [dir]: true,
    });
  });

  it("finds instruction files above the working directory", () => {
    const dir = project();
    git(dir, "init", "-q");
    const sub = join(dir, "src");
    mkdirSync(sub);
    expect(hasTrustRequiringResources(sub, home)).toBe(true);
  });

  it("lets a nested refusal stand against a trusted parent", () => {
    const parent = project();
    const nested = project("repo/vendor");
    setProjectTrust(parent, true, home);
    setProjectTrust(nested, false, home);
    expect([trusted(parent), trusted(nested)]).toEqual([true, false]);
  });

  it("does not extend trust in the home directory to projects below it", () => {
    const dir = project("home/code/repo");
    setProjectTrust(home, true, home);
    expect(isBroadFolder(home, home)).toBe(true);
    expect([trusted(home), trusted(dir)]).toEqual([true, false]);
  });

  it("sees through symlinks", () => {
    const dir = project();
    const link = join(root, "link");
    symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir");
    setProjectTrust(link, true, home);
    expect(trusted(dir)).toBe(true);
  });

  it("keeps folders confirmed by earlier versions", () => {
    const dir = project();
    writeFileSync(join(home, ".codepilot", "trusted-folders.json"), JSON.stringify({ folders: [{ path: dir }] }));
    expect(trusted(dir)).toBe(true);
    setProjectTrust(dir, false, home);
    expect(trusted(dir)).toBe(false);
  });
});

describe("git worktrees", () => {
  it("follow the decision for their main checkout", () => {
    const main = project();
    git(main, "init", "-q");
    git(main, "add", ".");
    git(main, "commit", "-qm", "init");
    const tree = join(root, "elsewhere", "tree");
    git(main, "worktree", "add", "-q", tree);
    expect(trusted(tree)).toBe(false);
    setProjectTrust(main, true, home);
    expect(trusted(tree)).toBe(true);
  });

  it("cannot be claimed by a directory the main repository does not know", () => {
    const main = project();
    git(main, "init", "-q");
    git(main, "add", ".");
    git(main, "commit", "-qm", "init");
    git(main, "worktree", "add", "-q", join(root, "real"));
    setProjectTrust(main, true, home);
    const fake = project("fake");
    writeFileSync(join(fake, ".git"), `gitdir: ${join(main, ".git", "worktrees", "real")}\n`);
    expect(trusted(fake)).toBe(false);
  });
});

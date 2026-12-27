// biome-ignore-all lint/suspicious/noTemplateCurlyInString: literal template placeholders are fixture, seed, or config data
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  loadConfig,
  loadConfigWithSources,
  mergeConfig,
  validateConfig,
  interpolateEnv,
  useProvider,
  resolveModelAlias,
  DEFAULT_CONFIG,
  HooksConfigSchema,
  SandboxConfigSchema,
} from "@codepilot/config/config.js";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("mergeConfig (legacy compat)", () => {
  it("handles empty inputs", () => {
    expect(mergeConfig(undefined, undefined)).toEqual({});
  });
  it("applies override fields", () => {
    const r = mergeConfig({ provider: "openai", model: "x" }, { model: "y", permissionMode: "yolo" });
    expect(r.provider).toBe("openai");
    expect(r.model).toBe("y");
    expect(r.permissionMode).toBe("yolo");
  });
  it("concatenates autoApprove", () => {
    const r = mergeConfig({ autoApprove: ["a"] }, { autoApprove: ["b"] });
    expect(r.autoApprove).toEqual(["a", "b"]);
  });
  it("unions sandbox writablePaths and readablePaths across layers", () => {
    const r = mergeConfig(
      {
        sandbox: {
          writablePaths: ["/user/extra"],
          readablePaths: ["/user/read"],
        },
      },
      {
        sandbox: {
          writablePaths: ["/repo/extra"],
          readablePaths: ["/repo/read"],
        },
      },
    );
    expect(r.sandbox?.writablePaths).toEqual(["/user/extra", "/repo/extra"]);
    expect(r.sandbox?.readablePaths).toEqual(["/user/read", "/repo/read"]);
  });
  it("concatenates hook entries per event in layer order", () => {
    const r = mergeConfig(
      {
        hooks: {
          PreToolUse: [{ matcher: "bash", command: "user-guard" }],
          PostToolUse: [{ matcher: "*", command: "user-notify" }],
        },
      },
      {
        hooks: {
          PreToolUse: [{ matcher: "edit_file", command: "project-format" }],
        },
      },
    );
    expect(r.hooks?.PreToolUse).toEqual([
      { matcher: "bash", command: "user-guard" },
      { matcher: "edit_file", command: "project-format" },
    ]);
    expect(r.hooks?.PostToolUse).toEqual([{ matcher: "*", command: "user-notify" }]);
  });
  it("merges mcpServers", () => {
    const r = mergeConfig({ mcpServers: { s1: { command: "x" } } }, { mcpServers: { s2: { command: "y" } } });
    expect(Object.keys(r.mcpServers!)).toEqual(["s1", "s2"]);
  });
});

describe("loadConfig (legacy compat)", () => {
  it("reads .codepilot/config.json from cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    mkdirSync(join(dir, ".codepilot"), { recursive: true });
    writeFileSync(join(dir, ".codepilot/config.json"), JSON.stringify({ model: "z" }), "utf-8");
    const cfg = await loadConfig(dir);
    expect(cfg.model).toBe("z");
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns a valid config when no files exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    const cfg = await loadConfig(dir);
    expect(cfg.permissionMode).toBe("auto");
    expect(cfg.agentMode).toBe("agent");
    expect(cfg.contextWindow).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("interpolateEnv", () => {
  it("expands ${ENV}", () => {
    process.env.TEST_FOO_BAR = "secret";
    expect(interpolateEnv({ apiKey: "${TEST_FOO_BAR}" })).toEqual({
      apiKey: "secret",
    });
    delete process.env.TEST_FOO_BAR;
  });

  it("expands ${ENV:-default}", () => {
    delete process.env.TEST_FOO_DEFAULT;
    expect(interpolateEnv({ baseURL: "${TEST_FOO_DEFAULT:-https://x.test/v1}" })).toEqual({
      baseURL: "https://x.test/v1",
    });
  });

  it("prefers env over default when both are set", () => {
    process.env.TEST_FOO_PREF = "real";
    expect(interpolateEnv({ baseURL: "${TEST_FOO_PREF:-fallback}" })).toEqual({
      baseURL: "real",
    });
    delete process.env.TEST_FOO_PREF;
  });

  it("walks nested objects and arrays", () => {
    process.env.TEST_NESTED = "n";
    const out = interpolateEnv({
      autoApprove: ["${TEST_NESTED}"],
      mcpServers: { s: { command: "${TEST_NESTED}" } },
    });
    expect(out).toEqual({
      autoApprove: ["n"],
      mcpServers: { s: { command: "n" } },
    });
    delete process.env.TEST_NESTED;
  });

  it("leaves non-strings alone", () => {
    expect(interpolateEnv({ maxTokens: 1234, enabled: true, x: null })).toEqual({
      maxTokens: 1234,
      enabled: true,
      x: null,
    });
  });
});

describe("validateConfig", () => {
  it("accepts a minimal valid config", () => {
    const r = validateConfig({ provider: "openai" });
    expect(r.provider).toBe("openai");
  });

  it("accepts the onboardedAt first-run marker", () => {
    const r = validateConfig({ onboardedAt: "2026-01-01T00:00:00.000Z" });
    expect(r.onboardedAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("accepts the sessions reconcile block", () => {
    const r = validateConfig({
      sessions: { reconcileOnBoot: false },
    }) as { sessions?: { reconcileOnBoot?: boolean } };
    expect(r.sessions?.reconcileOnBoot).toBe(false);
  });

  it("rejects the removed autoResumeAfterCrash knob (strict schema)", () => {
    expect(() => validateConfig({ sessions: { autoResumeAfterCrash: true } as never })).toThrow();
  });

  it("accepts the openai responses apiStyle", () => {
    const r = validateConfig({ provider: "openai", apiStyle: "responses" }) as {
      apiStyle?: string;
    };
    expect(r.apiStyle).toBe("responses");
    expect(validateConfig({ apiStyle: "chat" })).toBeTruthy();
  });

  it("rejects an unknown apiStyle", () => {
    expect(() => validateConfig({ apiStyle: "grpc" as never })).toThrow();
  });

  it("accepts a convergence threshold block", () => {
    const r = validateConfig({
      convergence: {
        cap: 20,
        hardSlack: 2,
        noProgressSoft: 6,
        noProgressStrong: 10,
        noProgressLock: 0,
        noExplorationSoft: 10,
        noExplorationStrong: 15,
        noExplorationLock: 0,
        remainingNudgeAt: 3,
      },
    }) as {
      convergence?: {
        cap?: number;
        remainingNudgeAt?: number;
        noProgressLock?: number;
        noExplorationLock?: number;
      };
    };
    expect(r.convergence?.cap).toBe(20);
    expect(r.convergence?.remainingNudgeAt).toBe(3);
    expect(r.convergence?.noProgressLock).toBe(0);
    expect(r.convergence?.noExplorationLock).toBe(0);
  });

  it("rejects an unknown convergence key", () => {
    expect(() => validateConfig({ convergence: { bogus: 1 } as never })).toThrow();
  });

  it("accepts a codeMode runtime block", () => {
    const vm = validateConfig({ codeMode: { runtime: "vm" } }) as {
      codeMode?: { runtime?: string };
    };
    expect(vm.codeMode?.runtime).toBe("vm");
    const sub = validateConfig({ codeMode: { runtime: "subprocess" } }) as {
      codeMode?: { runtime?: string };
    };
    expect(sub.codeMode?.runtime).toBe("subprocess");
  });

  it("rejects an unknown codeMode runtime and extra key", () => {
    expect(() => validateConfig({ codeMode: { runtime: "wasm" } as never })).toThrow();
    expect(() => validateConfig({ codeMode: { bogus: 1 } as never })).toThrow();
  });

  it("accepts a sandbox gitWrite mode and rejects an unknown one", () => {
    for (const gitWrite of ["protect", "protect-metadata", "allow-git-cli", "ask"] as const) {
      const r = validateConfig({ sandbox: { gitWrite } }) as {
        sandbox?: { gitWrite?: string };
      };
      expect(r.sandbox?.gitWrite).toBe(gitWrite);
    }
    expect(() => validateConfig({ sandbox: { gitWrite: "always" } as never })).toThrow();
  });

  it("accepts a sandbox tmpWrite mode and rejects an unknown one", () => {
    for (const tmpWrite of ["private", "host", "off"] as const) {
      const r = validateConfig({ sandbox: { tmpWrite } }) as {
        sandbox?: { tmpWrite?: string };
      };
      expect(r.sandbox?.tmpWrite).toBe(tmpWrite);
    }
    expect(() => validateConfig({ sandbox: { tmpWrite: "shared" } as never })).toThrow();
  });

  it("accepts a doomLoop threshold + exclude block", () => {
    const r = validateConfig({
      doomLoop: {
        warnAt: 5,
        refuseAt: 10,
        seqWindow: 8,
        seqRepeat: 5,
        pathWarnAt: 4,
        pathOverlap: 0.5,
        seqRefuse: false,
        exclude: ["bash", "read_file::*logs/*"],
      },
    }) as {
      doomLoop?: { refuseAt?: number; seqRefuse?: boolean; exclude?: string[] };
    };
    expect(r.doomLoop?.refuseAt).toBe(10);
    expect(r.doomLoop?.seqRefuse).toBe(false);
    expect(r.doomLoop?.exclude).toEqual(["bash", "read_file::*logs/*"]);
  });

  it("rejects an unknown doomLoop key / out-of-range overlap", () => {
    expect(() => validateConfig({ doomLoop: { bogus: 1 } as never })).toThrow();
    expect(() => validateConfig({ doomLoop: { pathOverlap: 2 } })).toThrow();
  });

  it("accepts a declarative status-line preset block", () => {
    const r = validateConfig({
      statusLine: {
        type: "preset",
        preset: "verbose",
        items: ["model", "context", "branch"],
      },
    }) as { statusLine?: { type: string; preset?: string; items?: string[] } };
    expect(r.statusLine?.type).toBe("preset");
    expect(r.statusLine?.preset).toBe("verbose");
    expect(r.statusLine?.items).toEqual(["model", "context", "branch"]);
  });

  it("accepts a custom status-line command block", () => {
    const r = validateConfig({
      statusLine: {
        type: "command",
        command: "~/bin/statusline.sh",
        timeoutMs: 1500,
      },
    }) as {
      statusLine?: { type: string; command?: string; timeoutMs?: number };
    };
    expect(r.statusLine?.type).toBe("command");
    expect(r.statusLine?.command).toBe("~/bin/statusline.sh");
    expect(r.statusLine?.timeoutMs).toBe(1500);
  });

  it("rejects an unknown status-line preset item", () => {
    expect(() =>
      validateConfig({
        statusLine: { type: "preset", items: ["bogus"] } as never,
      }),
    ).toThrow();
  });

  it("accepts the promptCache ttl block", () => {
    const r = validateConfig({ promptCache: { ttl: "1h" } }) as {
      promptCache?: { ttl?: string };
    };
    expect(r.promptCache?.ttl).toBe("1h");
    expect(validateConfig({ promptCache: { ttl: "5m" } })).toBeTruthy();
    expect(() => validateConfig({ promptCache: { ttl: "2h" } })).toThrow();
  });

  it("accepts the context preciseCount block", () => {
    const r = validateConfig({ context: { preciseCount: "on-demand" } }) as {
      context?: { preciseCount?: string };
    };
    expect(r.context?.preciseCount).toBe("on-demand");
    expect(validateConfig({ context: { preciseCount: "off" } })).toBeTruthy();
    expect(() => validateConfig({ context: { preciseCount: "always" } })).toThrow();
  });

  it("accepts the memory recall block", () => {
    const r = validateConfig({
      memory: { autoRecall: false, recallMax: 3, maxUnusedDays: 14 },
    }) as {
      memory?: {
        autoRecall?: boolean;
        recallMax?: number;
        maxUnusedDays?: number;
      };
    };
    expect(r.memory?.autoRecall).toBe(false);
    expect(r.memory?.recallMax).toBe(3);
    expect(r.memory?.maxUnusedDays).toBe(14);
    expect(() => validateConfig({ memory: { recallMax: 0 } })).toThrow();
    expect(() => validateConfig({ memory: { recallMax: 99 } })).toThrow();
    expect(() => validateConfig({ memory: { maxUnusedDays: -1 } })).toThrow();
  });

  it("accepts the degeneration guard block", () => {
    const r = validateConfig({
      degeneration: {
        enabled: false,
        windowChars: 4000,
        maxPeriod: 200,
        minRepeats: 20,
        threshold: 0.95,
        checkEveryChars: 8000,
      },
    }) as { degeneration?: { enabled?: boolean; threshold?: number } };
    expect(r.degeneration?.enabled).toBe(false);
    expect(r.degeneration?.threshold).toBe(0.95);
    // Out-of-range values are rejected.
    expect(() => validateConfig({ degeneration: { threshold: 0.4 } })).toThrow();
    expect(() => validateConfig({ degeneration: { threshold: 1.5 } })).toThrow();
    expect(() => validateConfig({ degeneration: { maxPeriod: 1 } })).toThrow();
    expect(() => validateConfig({ degeneration: { unknown: 1 } as never })).toThrow();
  });

  it("accepts a maxReadBytes limit and rejects a too-small one", () => {
    const r = validateConfig({ maxReadBytes: 1_000_000 }) as {
      maxReadBytes?: number;
    };
    expect(r.maxReadBytes).toBe(1_000_000);
    expect(() => validateConfig({ maxReadBytes: 100 })).toThrow();
    expect(() => validateConfig({ maxReadBytes: 1.5 as never })).toThrow();
  });

  it("accepts a grep backend and rejects an unknown one", () => {
    const r = validateConfig({ grep: { backend: "rg" } }) as {
      grep?: { backend?: string };
    };
    expect(r.grep?.backend).toBe("rg");
    expect(() => validateConfig({ grep: { backend: "fast" } as never })).toThrow();
    expect(() => validateConfig({ grep: { unknown: 1 } as never })).toThrow();
  });

  it("accepts plugin tool-discovery controls", () => {
    const r = validateConfig({
      pluginToolDiscovery: "lazy",
      pluginLazyThreshold: 12,
    }) as { pluginToolDiscovery?: string; pluginLazyThreshold?: number };
    expect(r.pluginToolDiscovery).toBe("lazy");
    expect(r.pluginLazyThreshold).toBe(12);
    expect(() => validateConfig({ pluginToolDiscovery: "sometimes" as never })).toThrow();
    expect(() => validateConfig({ pluginLazyThreshold: 0 })).toThrow();
    expect(() => validateConfig({ pluginLazyThreshold: 9999 })).toThrow();
  });

  it("accepts a custom web_search template", () => {
    const r = validateConfig({
      webSearch: {
        provider: "custom",
        custom: {
          method: "POST",
          url: "https://api.example.com/search?q={query}",
          headers: { Authorization: "Bearer ${MY_KEY}" },
          body: '{"q":"{query}"}',
          resultsPath: "data.items",
          fields: { title: "name", url: "link", snippet: "desc" },
        },
      },
    }) as { webSearch?: { provider?: string; custom?: { url?: string } } };
    expect(r.webSearch?.provider).toBe("custom");
    expect(r.webSearch?.custom?.url).toContain("{query}");
  });

  it("rejects unknown top-level keys with a readable path", () => {
    let err: Error | undefined;
    try {
      validateConfig({ unknownKey: 1 });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/Invalid CodePilot config/);
    expect(err!.message).toMatch(/unknownKey/);
  });

  it("rejects bad permissionMode values with field path", () => {
    let err: Error | undefined;
    try {
      validateConfig({ permissionMode: "lol" });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/permissionMode/);
  });

  it("rejects non-URL baseURL", () => {
    expect(() => validateConfig({ baseURL: "not-a-url" })).toThrow(/baseURL/);
  });

  it("rejects negative maxTokens", () => {
    expect(() => validateConfig({ maxTokens: -1 })).toThrow(/maxTokens/);
  });

  it("rejects malformed mcpServers", () => {
    expect(() => validateConfig({ mcpServers: { bad: { args: ["x"] } } })).toThrow(/mcpServers\.bad.*command/);
  });

  it("accepts an HTTP MCP transport", () => {
    const cfg = validateConfig({
      mcpServers: {
        "http-srv": {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer x" },
        },
      },
    });
    expect(cfg.mcpServers?.["http-srv"].url).toBe("https://mcp.example.com/mcp");
  });

  it("accepts OAuth fields on an HTTP/SSE MCP transport", () => {
    const cfg = validateConfig({
      mcpServers: {
        "oauth-srv": {
          type: "http",
          url: "https://mcp.example.com/mcp",
          oauthClientId: "client-123",
          oauthClientSecret: "secret-abc",
          oauthScopes: ["openid", "profile"],
        },
      },
    });
    const srv = cfg.mcpServers?.["oauth-srv"];
    expect(srv?.oauthClientId).toBe("client-123");
    expect(srv?.oauthClientSecret).toBe("secret-abc");
    expect(srv?.oauthScopes).toEqual(["openid", "profile"]);
  });
});

describe("loadConfigWithSources layered merge", () => {
  it("applies defaults < env < caller when no files exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-merge-"));
    process.env.CODEPILOT_MODEL = "from-env";
    process.env.CODEPILOT_API_KEY = "env-key";
    try {
      const result = await loadConfigWithSources(dir, {
        provider: "openai",
        model: "from-caller",
      });
      const names = result.sources.map((s) => s.name);
      // user/repo are skipped when their files are absent.
      expect(names).toEqual(["defaults", "env", "caller"]);
      // provider from caller
      expect(result.config.provider).toBe("openai");
      // model from caller (overrides env)
      expect(result.config.model).toBe("from-caller");
      // apiKey from env (caller didn't set)
      expect(result.config.apiKey).toBe("env-key");
      // permissionMode from defaults
      expect(result.config.permissionMode).toBe("auto");
    } finally {
      delete process.env.CODEPILOT_MODEL;
      delete process.env.CODEPILOT_API_KEY;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("includes the repo layer when .codepilot/config.json exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-merge-"));
    mkdirSync(join(dir, ".codepilot"), { recursive: true });
    writeFileSync(join(dir, ".codepilot/config.json"), JSON.stringify({ model: "from-repo" }), "utf-8");
    try {
      const result = await loadConfigWithSources(dir);
      const names = result.sources.map((s) => s.name);
      expect(names).toContain("repo");
      expect(result.config.model).toBe("from-repo");
      const repoLayer = result.sources.find((s) => s.name === "repo");
      expect(repoLayer!.source).toBe(join(dir, ".codepilot/config.json"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads user-level config from the temporary CODEPILOT_HOME", async () => {
    // setup.ts redirected CODEPILOT_HOME to a temp dir at module load.
    // Exercise the loader with a user file under that temporary home.
    const fs = await import("node:fs/promises");
    const path = await import("node:path");
    const userPath = path.join(process.env.CODEPILOT_HOME!, ".codepilot", "config.json");
    await fs.mkdir(path.dirname(userPath), { recursive: true });
    const original = await fs.readFile(userPath, "utf-8").catch(() => undefined as string | undefined);
    await fs.writeFile(userPath, JSON.stringify({ permissionMode: "auto-edit" }), "utf-8");
    const dir = mkdtempSync(join(tmpdir(), "cfg-user-"));
    try {
      const result = await loadConfigWithSources(dir);
      expect(result.config.permissionMode).toBe("auto-edit");
      const userLayer = result.sources.find((s) => s.name === "user");
      expect(userLayer).toBeDefined();
      expect(userLayer!.source).toBe(userPath);
    } finally {
      if (original !== undefined) {
        await fs.writeFile(userPath, original, "utf-8");
      } else {
        await fs.rm(userPath, { force: true });
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("env interpolation happens before validation", async () => {
    const home = mkdtempSync(join(tmpdir(), "cfg-interp-"));
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    writeFileSync(join(home, ".codepilot/config.json"), JSON.stringify({ apiKey: "${TEST_INTERP_KEY:-fallback-key}" }), "utf-8");
    delete process.env.TEST_INTERP_KEY;
    try {
      const { config } = await loadConfigWithSources(undefined, undefined, {
        homeDir: home,
      });
      expect(config.apiKey).toBe("fallback-key");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("managed config lockdown", () => {
  let managedPath: string;
  let managedDir: string;

  beforeEach(() => {
    managedDir = mkdtempSync(join(tmpdir(), "cfg-managed-"));
    managedPath = join(managedDir, "managed.json");
    process.env.CODEPILOT_MANAGED_CONFIG = managedPath;
  });
  afterEach(() => {
    delete process.env.CODEPILOT_MANAGED_CONFIG;
    rmSync(managedDir, { recursive: true, force: true });
  });

  function writeManaged(obj: unknown) {
    writeFileSync(managedPath, JSON.stringify(obj), "utf-8");
  }

  it("locks policy-critical keys so user/caller cannot override them", async () => {
    writeManaged({
      permissionMode: "ask",
      provider: "anthropic",
      sandbox: { mode: "read-only", network: false, fallback: "deny" },
      mcpAllowedServers: ["github"],
    });
    const dir = mkdtempSync(join(tmpdir(), "cfg-managed-cwd-"));
    try {
      // A user/caller tries to weaken every locked key — all must be ignored.
      const result = await loadConfigWithSources(dir, {
        permissionMode: "yolo",
        provider: "openai",
        sandbox: { mode: "off", network: true, fallback: "allow-unsandboxed" },
        mcpAllowedServers: ["anything"],
      });
      expect(result.config.permissionMode).toBe("ask");
      expect(result.config.provider).toBe("anthropic");
      expect(result.config.sandbox).toEqual({
        mode: "read-only",
        network: false,
        fallback: "deny",
      });
      expect(result.config.mcpAllowedServers).toEqual(["github"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves non-locked keys as soft managed defaults the user can override", async () => {
    // model is NOT a lock-key: managed sets a default, the caller overrides it.
    writeManaged({ model: "managed-model", permissionMode: "ask" });
    const dir = mkdtempSync(join(tmpdir(), "cfg-managed-cwd-"));
    try {
      const result = await loadConfigWithSources(dir, { model: "my-model" });
      expect(result.config.model).toBe("my-model"); // soft default overridden
      expect(result.config.permissionMode).toBe("ask"); // lock-key still enforced
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not lock a key the managed layer did not set", async () => {
    // managed sets only provider; permissionMode is free for the caller.
    writeManaged({ provider: "anthropic" });
    const dir = mkdtempSync(join(tmpdir(), "cfg-managed-cwd-"));
    try {
      const result = await loadConfigWithSources(dir, {
        permissionMode: "yolo",
      });
      expect(result.config.provider).toBe("anthropic"); // locked
      expect(result.config.permissionMode).toBe("yolo"); // not set by managed → free
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps managed hooks ahead of lower-layer hooks even when a patch deletes hooks", async () => {
    writeManaged({
      hooks: {
        PreToolUse: [{ matcher: "bash", command: "managed-guard" }],
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "cfg-managed-hooks-"));
    try {
      const result = await loadConfigWithSources(
        dir,
        {
          hooks: {
            PreToolUse: [{ matcher: "edit_file", command: "caller-format" }],
          },
        },
        { patch: { hooks: null } },
      );
      expect(result.config.hooks?.PreToolUse).toEqual([
        expect.objectContaining({
          matcher: "bash",
          command: "managed-guard",
          provenance: expect.objectContaining({
            kind: "config",
            layer: "managed",
          }),
        }),
      ]);

      const additive = await loadConfigWithSources(dir, {
        hooks: {
          PreToolUse: [{ matcher: "edit_file", command: "caller-format" }],
        },
      });
      expect(additive.config.hooks?.PreToolUse).toEqual([
        expect.objectContaining({
          matcher: "bash",
          command: "managed-guard",
          provenance: expect.objectContaining({
            kind: "config",
            layer: "managed",
          }),
        }),
        expect.objectContaining({
          matcher: "edit_file",
          command: "caller-format",
          provenance: expect.objectContaining({
            kind: "config",
            layer: "caller",
          }),
        }),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces non-weakening managed permissions (deny/ask union and boundary floor)", async () => {
    writeManaged({
      permissions: {
        deny: ["bash(rm -rf *)", "edit_file(*.env)"],
        ask: ["bash(git push *)"],
        workspaceBoundary: "deny-write",
        workspaceBoundaryRead: "ask",
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "cfg-managed-perms-"));
    try {
      // Lower layer tries to replace deny/ask with empty/smaller lists and relax boundaries.
      const result = await loadConfigWithSources(dir, {
        permissions: {
          deny: ["bash(curl *)"],
          ask: [],
          allow: ["bash(npm test *)"],
          workspaceBoundary: "ask",
          workspaceBoundaryRead: "allow",
        },
      });
      expect(result.config.permissions?.deny).toEqual(["bash(rm -rf *)", "edit_file(*.env)", "bash(curl *)"]);
      expect(result.config.permissions?.ask).toEqual(["bash(git push *)"]);
      expect(result.config.permissions?.allow).toEqual(["bash(npm test *)"]);
      expect(result.config.permissions?.workspaceBoundary).toBe("deny-write");
      expect(result.config.permissions?.workspaceBoundaryRead).toBe("ask");

      // Tightening workspaceBoundary from deny-write to deny-read-write IS allowed.
      const tighter = await loadConfigWithSources(dir, {
        permissions: { workspaceBoundary: "deny-read-write" },
      });
      expect(tighter.config.permissions?.workspaceBoundary).toBe("deny-read-write");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("useProvider", () => {
  it("switches to a named preset", () => {
    const cfg = {
      providers: {
        work: {
          provider: "openai" as const,
          baseURL: "https://x.test",
          apiKey: "k",
          model: "gpt-x",
        },
        home: { provider: "anthropic" as const, model: "claude-x" },
      },
    } as const;
    const r = useProvider(cfg as any, "work");
    expect(r.provider).toBe("openai");
    expect(r.baseURL).toBe("https://x.test");
    expect(r.apiKey).toBe("k");
    expect(r.model).toBe("gpt-x");
  });
  it("throws on unknown preset", () => {
    expect(() => useProvider({} as any, "ghost")).toThrow(/Unknown provider preset/);
  });
  it("carries over azureApiVersion (consumed by the Azure provider)", () => {
    const cfg = {
      providers: {
        az: {
          provider: "azure" as const,
          baseURL: "https://x.openai.azure.com",
          model: "gpt-4o",
          azureApiVersion: "2024-10-21",
        },
      },
    } as const;
    const r = useProvider(cfg as any, "az");
    expect(r.provider).toBe("azure");
    expect(r.azureApiVersion).toBe("2024-10-21");
  });
  it("flattens apiStyle and custom request headers", () => {
    const cfg = {
      providers: {
        gw: {
          provider: "openai" as const,
          baseURL: "https://gateway.example/inference/openai/v1",
          apiKey: "k",
          model: "gpt-x",
          apiStyle: "responses" as const,
          headers: {
            "X-Custom": "1",
            Authorization: "should-not-replace-auth",
          },
        },
      },
    };
    const r = useProvider(cfg as any, "gw");
    expect(r.apiStyle).toBe("responses");
    expect(r.headers).toEqual({
      "X-Custom": "1",
      Authorization: "should-not-replace-auth",
    });
  });
  it("clears headers when switching to a preset without them", () => {
    const cfg = {
      headers: { "X-Old": "1" },
      providers: {
        plain: {
          provider: "openai" as const,
          baseURL: "https://x.test",
          model: "m",
        },
      },
    };
    const r = useProvider(cfg as any, "plain");
    expect(r.headers).toBeUndefined();
  });
  it("accepts headers on a provider preset", () => {
    const r = validateConfig({
      providers: {
        gw: {
          provider: "openai",
          baseURL: "https://x.test/v1",
          headers: { "HTTP-Referer": "https://app.example" },
        },
      },
    }) as { providers?: Record<string, { headers?: Record<string, string> }> };
    expect(r.providers?.gw?.headers?.["HTTP-Referer"]).toBe("https://app.example");
  });
  it("drops a smallModel inherited from a different endpoint", () => {
    const cfg = {
      provider: "openai",
      baseURL: "https://ali.test",
      smallModel: "deepseek-v4.1-flash",
      providers: {
        gw: {
          provider: "openai" as const,
          baseURL: "http://127.0.0.1:3456/v1",
          models: ["jdcloud/GLM-5.2"],
        },
        ali: {
          provider: "openai" as const,
          baseURL: "https://ali.test",
          models: ["deepseek-v4.1-flash"],
        },
      },
    };
    expect(useProvider(cfg as any, "gw").smallModel).toBeUndefined();
    expect(useProvider(cfg as any, "ali").smallModel).toBe("deepseek-v4.1-flash");
  });
});

describe("resolveModelAlias", () => {
  it("resolves an alias to its target", () => {
    const cfg = {
      model: "fast",
      models: { aliases: { fast: "gpt-5-mini" } },
    } as any;
    expect(resolveModelAlias(cfg)).toBe("gpt-5-mini");
  });
  it("returns the value as-is when no alias matches", () => {
    const cfg = { model: "claude-x" } as any;
    expect(resolveModelAlias(cfg)).toBe("claude-x");
  });
  it("returns undefined when no model is set", () => {
    expect(resolveModelAlias({} as any)).toBeUndefined();
  });
});

describe("DEFAULT_CONFIG", () => {
  it("exposes a frozen, sensible default", () => {
    expect(DEFAULT_CONFIG.permissionMode).toBe("auto");
    expect(DEFAULT_CONFIG.agentMode).toBe("agent");
    expect(DEFAULT_CONFIG.contextWindow).toBeUndefined();
  });
});

describe("HooksConfigSchema", () => {
  it("accepts failClosed on a PreToolUse entry", () => {
    const parsed = HooksConfigSchema.safeParse({
      PreToolUse: [{ matcher: "bash", command: "check.sh", failClosed: true }],
    });
    expect(parsed.success).toBe(true);
  });

  it("accepts SessionEnd entries", () => {
    const parsed = HooksConfigSchema.safeParse({
      SessionEnd: [{ matcher: "*", command: "cleanup.sh" }],
    });
    expect(parsed.success).toBe(true);
  });
});

describe("SandboxConfigSchema", () => {
  it("accepts the opt-in strictReadModel flag", () => {
    expect(SandboxConfigSchema.safeParse({ strictReadModel: true }).success).toBe(true);
    expect(SandboxConfigSchema.safeParse({ strictReadModel: "yes" }).success).toBe(false);
  });
});

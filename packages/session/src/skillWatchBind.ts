import { watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { discoverSkills } from "@codepilot/skills/skills.js";
import { StaticSkillStore } from "@codepilot/tools/skill.js";
import type { Skill } from "@codepilot/skills/skills.js";
import type { SkillToolHandle } from "@codepilot/tools/skill.js";

type SkillWatchHost = {
  disposed: boolean;
  cwd: string;
  config: {
    skills?:
      | {
          enabled?: boolean | undefined;
          dirs?: string[] | undefined;
          disabled?: string[] | undefined;
        }
      | undefined;
  };
  discoveredSkills: readonly Skill[];
  setDiscoveredSkills(value: readonly Skill[]): void;
  skillToolHandle: SkillToolHandle | null;
  pluginSkillDirs: readonly string[];
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
};

const watchers = new WeakMap<SkillWatchHost, { close(): void }>();

function skillRoots(host: SkillWatchHost): string[] {
  const configured = (host.config.skills?.dirs ?? []).filter((d): d is string => typeof d === "string" && d.trim().length > 0);
  return [
    join(host.cwd, ".codepilot", "skills"),
    join(homedir(), ".codepilot", "skills"),
    ...host.pluginSkillDirs,
    ...configured.map((d) => (d.startsWith("/") ? d : join(host.cwd, d))),
  ];
}

async function rediscover(host: SkillWatchHost): Promise<void> {
  if (host.disposed) return;
  const skillsCfg = host.config.skills;
  if (skillsCfg?.enabled === false) {
    host.setDiscoveredSkills([]);
  } else {
    const configuredDirs = (skillsCfg?.dirs ?? []).filter((d): d is string => typeof d === "string" && d.trim().length > 0);
    host.setDiscoveredSkills(
      await discoverSkills(host.cwd, {
        extraDirs: [...host.pluginSkillDirs, ...configuredDirs],
        ...(skillsCfg?.disabled ? { disabledNames: skillsCfg.disabled } : {}),
      }).catch(() => host.discoveredSkills),
    );
  }
  host.skillToolHandle?.setStore(new StaticSkillStore([...host.discoveredSkills]));
  await host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
}

export function bindSkillWatch(host: SkillWatchHost): void {
  if (watchers.has(host)) return;
  if (host.config.skills?.enabled === false) return;
  const handles: FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fire = (): void => {
    if (host.disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void rediscover(host);
    }, 150);
    timer.unref?.();
  };
  for (const root of skillRoots(host)) {
    try {
      const w = watch(root, { recursive: true }, () => fire());
      w.on("error", () => undefined);
      w.unref?.();
      handles.push(w);
    } catch {
      /* missing root: discovery still runs at init/reload */
    }
  }
  watchers.set(host, {
    close() {
      if (timer) clearTimeout(timer);
      for (const h of handles) {
        try {
          h.close();
        } catch {
          /* already closed */
        }
      }
    },
  });
}

export function closeSkillWatch(host: SkillWatchHost): void {
  const w = watchers.get(host);
  if (!w) return;
  watchers.delete(host);
  w.close();
}

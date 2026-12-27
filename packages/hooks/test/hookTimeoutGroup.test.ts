import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCommandHook } from "../src/hooksHandlers.js";

describe("hook timeout", () => {
  it.skipIf(process.platform === "win32")("kills the whole process group", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hook-group-"));
    const marker = join(dir, "grandchild");
    const script = join(dir, "hook.sh");
    await writeFile(script, `#!/bin/sh\n(sleep 2; echo alive > "${marker}") &\nwait\n`);
    const result = await runCommandHook(`sh "${script}"`, {}, dir, 200);
    expect(result.timedOut).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });
});

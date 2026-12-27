import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSensitiveFile, writeSensitiveFileSync } from "@codepilot/platform/sensitiveWrite.js";

describe("writeSensitiveFile", () => {
  it("creates owner-only files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-sens-"));
    try {
      const a = join(dir, "a.key");
      const b = join(dir, "b.key");
      await writeSensitiveFile(a, "secret-a");
      writeSensitiveFileSync(b, "secret-b");
      expect(readFileSync(a, "utf8")).toBe("secret-a");
      expect(readFileSync(b, "utf8")).toBe("secret-b");
      if (process.platform !== "win32") {
        expect(statSync(a).mode & 0o777).toBe(0o600);
        expect(statSync(b).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

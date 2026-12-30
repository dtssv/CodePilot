import { createRequire } from "node:module";
import type Database from "better-sqlite3";

export type SqliteDriverName = "better-sqlite3" | "node:sqlite" | "bun:sqlite";

/** Load a SQLite implementation for the current runtime. Packaged binaries
 * are Bun-compiled and better-sqlite3 can NEVER load there — Bun refuses its
 * dlopen outright (oven-sh/bun#4290), so no packaging layout can fix it —
 * but Bun ships a builtin `bun:sqlite` with a deliberately compatible API.
 * Under plain Node (dev, npm installs) better-sqlite3 is the implementation.
 *
 * The adapter smooths over `pragma`, the one divergent method: better-sqlite3
 * has a first-class `db.pragma()`, bun:sqlite runs PRAGMA through exec/prepare.
 * Only three pragma shapes are used here: assignment writes, and the simple
 * single-value read of user_version. */
export function loadSqlite(prefer?: SqliteDriverName): typeof Database | null {
  const wantBun = prefer === "bun:sqlite" || (prefer === undefined && Boolean((process.versions as { bun?: string | undefined }).bun));
  const wantBetter = prefer === "better-sqlite3" || prefer === undefined;
  const wantNode = prefer === "node:sqlite" || prefer === undefined;
  if (wantBun) {
    try {
      const req = createRequire(import.meta.url);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const BunDatabase = (req("bun:sqlite") as any).Database;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return class BunSqliteAdapter {
        private readonly inner: any;
        constructor(filename: string) {
          this.inner = new BunDatabase(filename);
        }
        exec(sql: string) {
          return this.inner.exec(sql);
        }
        prepare(sql: string) {
          return this.inner.prepare(sql);
        }
        close() {
          return this.inner.close();
        }
        pragma(source: string, options?: { simple?: boolean | undefined }) {
          if (options?.simple || !source.includes("=")) {
            const row = this.inner.prepare(`PRAGMA ${source}`).get() as Record<string, unknown> | undefined;
            return row ? Object.values(row)[0] : undefined;
          }
          this.inner.exec(`PRAGMA ${source}`);
          return undefined;
        }
        // better-sqlite3's transaction() returns a callable runner with
        // immediate/deferred variants. bun:sqlite grew a compatible native
        // transaction() in later releases; where it is absent, emulate over
        // raw BEGIN/COMMIT — without this the reconcile transaction threw on
        // every call inside the compiled daemon and the index never filled.
        transaction(fn: () => void) {
          if (typeof this.inner.transaction === "function") {
            return this.inner.transaction(fn);
          }
          const runner = (): void => {
            this.inner.exec("BEGIN");
            try {
              fn();
              this.inner.exec("COMMIT");
            } catch (err) {
              try {
                this.inner.exec("ROLLBACK");
              } catch {
                /* already rolled back */
              }
              throw err;
            }
          };
          runner.immediate = (): void => {
            this.inner.exec("BEGIN IMMEDIATE");
            try {
              fn();
              this.inner.exec("COMMIT");
            } catch (err) {
              try {
                this.inner.exec("ROLLBACK");
              } catch {
                /* already rolled back */
              }
              throw err;
            }
          };
          runner.deferred = runner;
          runner.exclusive = runner.immediate;
          return runner;
        }
      } as unknown as typeof Database;
    } catch {
      /* bun:sqlite unavailable — fall through to better-sqlite3 probe */
    }
  }
  if (wantBetter) {
    try {
      // Lazy require so a missing/unbuildable native addon degrades to the
      // full-scan path instead of crashing the whole module graph.
      const req = createRequire(import.meta.url);
      const Better = req("better-sqlite3") as typeof Database;
      // ABI mismatch can surface at construction rather than require (Electron
      // and Node upgrades), so probe an in-memory database before selecting it.
      const probe = new Better(":memory:");
      probe.close();
      return Better;
    } catch {
      /* fall through to the node:sqlite probe */
    }
  }
  // node:sqlite (node >=22.5, flagless since 22.5+ in practice) is the
  // ABI-independent backend: Electron embeds a node whose ABI never matches
  // the prebuilt better-sqlite3 addon shipped in the bundle, so under the
  // desktop daemon the native require above ALWAYS fails — without this
  // fallback the index never opens and every session/list degenerates to a
  // full scan of the corpus.
  if (!wantNode) return null;
  try {
    const req = createRequire(import.meta.url);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const NodeDatabase = (req("node:sqlite") as any).DatabaseSync;
    if (typeof NodeDatabase !== "function") return null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const normalize = (v: any): any => {
      // node:sqlite binds strictly: booleans and undefined throw where
      // better-sqlite3 coerces them. Normalize at the boundary so callers
      // written against better-sqlite3 semantics work unchanged.
      if (typeof v === "boolean") return v ? 1 : 0;
      if (v === undefined) return null;
      return v;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const normalizeArgs = (args: any[]): any[] => {
      if (args.length === 1 && args[0] !== null && typeof args[0] === "object" && !Array.isArray(args[0])) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(args[0])) out[k] = normalize(v);
        return [out];
      }
      return args.map(normalize);
    };
    return class NodeSqliteAdapter {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      private readonly inner: any;
      constructor(filename: string) {
        this.inner = new NodeDatabase(filename);
      }
      exec(sql: string) {
        return this.inner.exec(sql);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prepare(sql: string): any {
        const stmt = this.inner.prepare(sql);
        return {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          run: (...args: any[]) => stmt.run(...normalizeArgs(args)),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          get: (...args: any[]) => stmt.get(...normalizeArgs(args)),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          all: (...args: any[]) => stmt.all(...normalizeArgs(args)),
        };
      }
      close() {
        return this.inner.close();
      }
      pragma(source: string, options?: { simple?: boolean | undefined }) {
        if (options?.simple || !source.includes("=")) {
          const row = this.inner.prepare(`PRAGMA ${source}`).get() as Record<string, unknown> | undefined;
          return row ? Object.values(row)[0] : undefined;
        }
        this.inner.exec(`PRAGMA ${source}`);
        return undefined;
      }
      // node:sqlite has no transaction() helper — emulate over raw
      // BEGIN/COMMIT, same as the bun adapter (see the rationale there).
      transaction(fn: () => void) {
        const runner = (): void => {
          this.inner.exec("BEGIN");
          try {
            fn();
            this.inner.exec("COMMIT");
          } catch (err) {
            try {
              this.inner.exec("ROLLBACK");
            } catch {
              /* already rolled back */
            }
            throw err;
          }
        };
        runner.immediate = (): void => {
          this.inner.exec("BEGIN IMMEDIATE");
          try {
            fn();
            this.inner.exec("COMMIT");
          } catch (err) {
            try {
              this.inner.exec("ROLLBACK");
            } catch {
              /* already rolled back */
            }
            throw err;
          }
        };
        runner.deferred = runner;
        runner.exclusive = runner.immediate;
        return runner;
      }
    } as unknown as typeof Database;
  } catch {
    return null;
  }
}

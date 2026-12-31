/**
 * One-time QR / link remote control pairing.
 *
 * Security model (stricter than a long-lived serve token):
 * - Pairing codes are single-use: redeemed once → consumed.
 * - Short TTL (default 2 minutes); unused codes expire.
 * - Bound to the local serve origin + an optional session id.
 * - Remote clients get a **scoped** control token (not the master serve token)
 *   with reduced privileges: prompt/cancel/follow only; no config mutation,
 *   no update-apply, no arbitrary workspace browse outside the bound cwd.
 * - Rate-limit minting to reduce QR spray / brute force.
 *
 * Persistence: `~/.codepilot/remote-control.json` (pairing + active grants).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { advertiseUrl } from "./netAdvertise.js";

const STORE = join(homedir(), ".codepilot", "remote-control.json");
const STORE_LOCK = `${STORE}.lock`;
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
const DEFAULT_TTL_MS = 2 * 60 * 1000;
const MAX_ACTIVE_PAIRINGS = 3;
const MINT_COOLDOWN_MS = 5_000;

interface RemotePairing {
  /** Public code shown in QR (not a secret by itself — one-time). */
  code: string;
  /** Hash of the redeem secret embedded in the deep link. */
  secretHash: string;
  createdAt: number;
  expiresAt: number;
  /** Primary (active) workspace the phone opens into. */
  cwd: string;
  /** All workspaces authorized for this pairing (includes `cwd`). The phone
   * lists exactly these; defaults to `[cwd]` for older single-workspace links. */
  cwds?: string[] | undefined;
  sessionId?: string | undefined;
  /** Serve URL the phone should connect to (ws/http). */
  serveUrl: string;
  consumed: boolean;
}

export interface RemoteGrant {
  /** Stable identifier for listing and per-device revocation. */
  id?: string | undefined;
  /** Opaque bearer for remote control (scoped). */
  token: string;
  createdAt: number;
  expiresAt: number;
  /** Primary (active) workspace. */
  cwd: string;
  /** All workspaces this grant may use (includes `cwd`). */
  cwds?: string[] | undefined;
  sessionId?: string | undefined;
  /** Capabilities allowed for this grant. */
  caps: ("prompt" | "cancel" | "follow" | "answer" | "manage")[];
}

interface StoreFile {
  pairings: RemotePairing[];
  grants: RemoteGrant[];
  lastMintAt: number;
}

function emptyStore(): StoreFile {
  return { pairings: [], grants: [], lastMintAt: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isStoredPairing(value: unknown): value is RemotePairing {
  return (
    isRecord(value) &&
    typeof value.code === "string" &&
    typeof value.secretHash === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.expiresAt === "number" &&
    typeof value.cwd === "string" &&
    typeof value.serveUrl === "string" &&
    typeof value.consumed === "boolean"
  );
}

function isStoredGrant(value: unknown): value is RemoteGrant {
  return (
    isRecord(value) &&
    typeof value.token === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.expiresAt === "number" &&
    typeof value.cwd === "string" &&
    Array.isArray(value.caps)
  );
}

export function remoteControlStorePath(): string {
  return STORE;
}

async function loadStore(): Promise<StoreFile> {
  let raw: string;
  try {
    raw = await readFile(STORE, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
    throw new Error(`Remote control credential store is unreadable (${STORE}): ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Remote control credential store is corrupt (${STORE}): invalid JSON. Repair or remove the file before pairing again.`);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.pairings) || !Array.isArray(parsed.grants)) {
    throw new Error(`Remote control credential store is corrupt (${STORE}): expected pairings and grants arrays.`);
  }
  if (!parsed.pairings.every(isStoredPairing) || !parsed.grants.every(isStoredGrant)) {
    throw new Error(`Remote control credential store is corrupt (${STORE}): invalid pairing or grant entry.`);
  }
  return {
    pairings: parsed.pairings,
    // Destructive host-management capability is not part of the remote-control
    // threat model; strip it from legacy grants on read so old store entries
    // cannot delete/trust/share outside the grant's original scope.
    grants: parsed.grants.map((grant) => ({
      ...grant,
      caps: grant.caps.filter((cap) => cap !== "manage"),
    })),
    lastMintAt: typeof parsed.lastMintAt === "number" ? parsed.lastMintAt : 0,
  };
}

async function saveStore(s: StoreFile): Promise<void> {
  const dir = dirname(STORE);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    /* chmod is best-effort on platforms that do not model POSIX modes */
  }
  const tmp = `${STORE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(tmp, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(s, null, 2)}\n`, "utf-8");
    await handle.sync().catch(() => {});
    await handle.close();
    handle = undefined;
    await rename(tmp, STORE);
    try {
      await chmod(STORE, 0o600);
    } catch {
      /* best effort */
    }
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  await mkdir(dirname(STORE), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  for (;;) {
    try {
      handle = await open(STORE_LOCK, "wx", 0o600);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const st = await stat(STORE_LOCK);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await unlink(STORE_LOCK).catch(() => {});
          continue;
        }
      } catch {
        /* lock disappeared between open and stat: retry immediately */
      }
      if (Date.now() >= deadline) {
        throw new Error("Remote control credential store is busy; try again.");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS + Math.floor(Math.random() * 20)));
    }
  }
  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() })).catch(() => {});
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await unlink(STORE_LOCK).catch(() => {});
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

function grantId(grant: RemoteGrant): string {
  return grant.id ?? createHash("sha256").update(grant.token).digest("hex").slice(0, 16);
}

function prune(s: StoreFile, now = Date.now()): StoreFile {
  return {
    ...s,
    pairings: s.pairings.filter((p) => !p.consumed && p.expiresAt > now),
    grants: s.grants.filter((g) => g.expiresAt > now),
  };
}

interface MintRemotePairingOpts {
  serveUrl: string;
  cwd: string;
  /** Additional workspaces to authorize alongside `cwd`. The phone lists the
   * union of `cwd` + these; omitted means the single bound workspace. */
  cwds?: string[] | undefined;
  sessionId?: string | undefined;
  ttlMs?: number | undefined;
  /** Grant lifetime after redeem (default 8h). */
  grantTtlMs?: number | undefined;
}

interface MintRemotePairingResult {
  /** Short human code (also in QR payload). */
  code: string;
  /** Full one-time URL for QR (contains secret; display once). */
  url: string;
  expiresAt: number;
  /** QR payload string (same as url for scanners). */
  qrPayload: string;
  /** True when loopback host was rewritten to a LAN IP. */
  rewritten?: boolean | undefined;
  /** Advisory for the UI (e.g. need --host 0.0.0.0). */
  warning?: string | undefined;
  /** LAN IP used in the QR URL, if rewritten. */
  lanIp?: string | undefined;
}

/**
 * Mint a one-time pairing. Throws if minting too frequently.
 */
export async function mintRemotePairing(opts: MintRemotePairingOpts): Promise<MintRemotePairingResult> {
  const advertised = advertiseUrl(opts.serveUrl);
  const serveUrl = advertised.url;
  return withStoreLock(async () => {
    const now = Date.now();
    const store = prune(await loadStore(), now);
    if (now - store.lastMintAt < MINT_COOLDOWN_MS) {
      throw new Error("Remote pairing rate-limited — wait a few seconds before minting another QR.");
    }
    if (store.pairings.length >= MAX_ACTIVE_PAIRINGS) {
      throw new Error("Too many unused pairing codes — wait for expiry or redeem/cancel existing ones.");
    }

    const code = randomBytes(3).toString("hex"); // 6 hex chars
    const secret = randomBytes(24).toString("base64url");
    const ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
    // Authorized set: the active cwd first, then any extras, deduped.
    const cwds = [opts.cwd, ...(opts.cwds ?? [])].filter((c, i, arr) => c && arr.indexOf(c) === i);
    const pairing: RemotePairing = {
      code,
      secretHash: hashSecret(secret),
      createdAt: now,
      expiresAt: now + ttl,
      cwd: opts.cwd,
      cwds,
      sessionId: opts.sessionId,
      serveUrl,
      consumed: false,
    };
    store.pairings.push(pairing);
    store.lastMintAt = now;
    await saveStore(store);

    const base = serveUrl.replace(/\/+$/, "");
    const url = `${base}/remote/pair?code=${encodeURIComponent(code)}&s=${encodeURIComponent(secret)}`;
    return {
      code,
      url,
      expiresAt: pairing.expiresAt,
      qrPayload: url,
      rewritten: advertised.rewritten,
      warning: advertised.warning,
      lanIp: advertised.lanIp,
    };
  });
}

interface RedeemRemotePairingResult {
  grant: RemoteGrant;
  cwd: string;
  cwds: string[];
  sessionId?: string | undefined;
  serveUrl: string;
}

/**
 * Redeem a one-time code+secret. Fails if already used, expired, or mismatch.
 */
export async function redeemRemotePairing(code: string, secret: string, opts?: { grantTtlMs?: number | undefined }): Promise<RedeemRemotePairingResult> {
  return withStoreLock(async () => {
    const now = Date.now();
    const store = prune(await loadStore(), now);
    const idx = store.pairings.findIndex((p) => !p.consumed && timingSafeStringEqual(p.code, code));
    if (idx < 0) {
      throw new Error("Invalid or already-used pairing code.");
    }
    const pairing = store.pairings[idx]!;
    if (pairing.expiresAt <= now) {
      store.pairings.splice(idx, 1);
      await saveStore(store);
      throw new Error("Pairing code expired.");
    }
    if (!timingSafeStringEqual(pairing.secretHash, hashSecret(secret))) {
      throw new Error("Pairing secret mismatch.");
    }

    pairing.consumed = true;
    store.pairings.splice(idx, 1);

    const grantTtl = opts?.grantTtlMs ?? 8 * 60 * 60 * 1000;
    const cwds = pairing.cwds?.length ? pairing.cwds : [pairing.cwd];
    const grant: RemoteGrant = {
      id: randomBytes(12).toString("hex"),
      token: randomBytes(32).toString("base64url"),
      createdAt: now,
      expiresAt: now + grantTtl,
      cwd: pairing.cwd,
      cwds,
      sessionId: pairing.sessionId,
      caps: ["prompt", "cancel", "follow", "answer"],
    };
    store.grants.push(grant);
    await saveStore(store);

    return {
      grant,
      cwd: pairing.cwd,
      cwds,
      sessionId: pairing.sessionId,
      serveUrl: pairing.serveUrl,
    };
  });
}

/** Validate a scoped remote-control bearer. */
export async function resolveRemoteGrant(token: string): Promise<RemoteGrant | null> {
  if (!token) return null;
  const now = Date.now();
  const store = prune(await loadStore(), now);
  let matched: RemoteGrant | null = null;
  for (const grant of store.grants) {
    if (timingSafeStringEqual(grant.token, token)) matched = grant;
  }
  return matched && matched.expiresAt > now ? matched : null;
}

export interface RemoteGrantSummary {
  id: string;
  createdAt: number;
  expiresAt: number;
  cwd: string;
  cwds?: string[] | undefined;
  sessionId?: string | undefined;
  caps: RemoteGrant["caps"];
}

/** Active remote devices (tokens withheld) for per-device management. */
export async function listRemoteGrants(): Promise<RemoteGrantSummary[]> {
  const now = Date.now();
  const store = prune(await loadStore(), now);
  return store.grants
    .filter((g) => g.expiresAt > now)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((g) => ({
      id: grantId(g),
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      cwd: g.cwd,
      ...(g.cwds ? { cwds: [...g.cwds] } : {}),
      ...(g.sessionId ? { sessionId: g.sessionId } : {}),
      caps: [...g.caps],
    }));
}

/** Revoke one remote device by id. Returns false when no active grant matches. */
export async function revokeRemoteGrant(id: string): Promise<boolean> {
  return withStoreLock(async () => {
    const store = prune(await loadStore(), Date.now());
    const before = store.grants.length;
    store.grants = store.grants.filter((g) => grantId(g) !== id);
    if (store.grants.length === before) return false;
    await saveStore(store);
    return true;
  });
}

export function remoteGrantAllows(grant: RemoteGrant, cap: RemoteGrant["caps"][number]): boolean {
  return grant.caps.includes(cap);
}

/** Revoke all grants and unused pairings (panic button). */
export async function revokeAllRemoteControl(): Promise<void> {
  await withStoreLock(async () => {
    await saveStore(emptyStore());
  });
}

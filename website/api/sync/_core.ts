// Zero-knowledge encrypted account sync API core (Web Standards Request/Response).
// Runs identically on Cloudflare Workers, Vercel Functions, and Node 22+.

export interface KdfParams {
  alg: "argon2id";
  m: number;
  t: number;
  p: number;
}

export interface EncryptedVaultBlob {
  nonceB64: string;
  ciphertextB64: string;
  contentHash: string;
}

export interface StoredAccount {
  accountId: string;
  username: string;
  kdfSaltB64: string;
  kdfParams: KdfParams;
  serverSaltB64: string;
  authHashB64: string;
  sessionGeneration: number;
  revision: number;
  updatedAt: string;
  vault: EncryptedVaultBlob;
}

export interface StoredSession {
  accountId: string;
  username: string;
  generation: number;
  expiresAt: number;
}

export interface SyncStorage {
  getAccount(usernameNorm: string): Promise<StoredAccount | null>;
  createAccountIfAbsent(usernameNorm: string, record: StoredAccount): Promise<boolean>;
  updateAccount(
    usernameNorm: string,
    expectedRevision: number,
    next: StoredAccount,
  ): Promise<{ ok: true } | { ok: false; current: StoredAccount | null }>;
  deleteAccount(usernameNorm: string): Promise<void>;
  getSession(tokenHash: string): Promise<StoredSession | null>;
  putSession(tokenHash: string, session: StoredSession, ttlSec: number): Promise<void>;
  deleteSession(tokenHash: string): Promise<void>;
}

export interface SyncHandlerOptions {
  storage: SyncStorage;
  pepper?: string;
  rateLimitDisabled?: boolean;
}

const DEFAULT_KDF: KdfParams = { alg: "argon2id", m: 32768, t: 3, p: 1 };
const PBKDF2_ITERS = 100_000; // Cloudflare Workers WebCrypto maximum
const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap
const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;

const te = new TextEncoder();

function toB64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromB64(raw: string): Uint8Array | null {
  try {
    const norm = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
    const bin = atob(norm + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function randomBytes(len: number): Uint8Array {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return buf;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(input)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashAuthSecret(secretBytes: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", secretBytes as BufferSource, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERS },
    key,
    256,
  );
  return new Uint8Array(bits);
}

async function syntheticSaltFor(pepper: string, usernameNorm: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    te.encode(pepper || "cadence-sync-pepper-v1"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(`salt:${usernameNorm}`)));
  return toB64Url(sig.slice(0, 16));
}

function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const norm = raw.trim().toLowerCase();
  return USERNAME_RE.test(norm) ? norm : null;
}

function validateKdfParams(raw: unknown): KdfParams | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (o.alg !== "argon2id") return null;
  const m = Number(o.m);
  const t = Number(o.t);
  const p = Number(o.p);
  if (!Number.isInteger(m) || m < 16384 || m > 262144) return null;
  if (!Number.isInteger(t) || t < 1 || t > 10) return null;
  if (!Number.isInteger(p) || p < 1 || p > 4) return null;
  return { alg: "argon2id", m, t, p };
}

function validateVaultBlob(raw: unknown): EncryptedVaultBlob | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.nonceB64 !== "string" || typeof o.ciphertextB64 !== "string" || typeof o.contentHash !== "string") {
    return null;
  }
  const nonce = fromB64(o.nonceB64);
  if (!nonce || nonce.length !== 12) return null;
  const ct = fromB64(o.ciphertextB64);
  if (!ct || ct.length < 16 || ct.length > MAX_BODY_BYTES) return null;
  const hash = o.contentHash.trim();
  if (hash.length < 16 || hash.length > 128) return null;
  return { nonceB64: o.nonceB64.trim(), ciphertextB64: o.ciphertextB64.trim(), contentHash: hash };
}

function corsHeaders(extra?: Record<string, string>): Headers {
  const h = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match",
    "Access-Control-Expose-Headers": "ETag",
  });
  if (extra) {
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
  }
  return h;
}

function jsonResp(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders(extraHeaders) });
}

async function readJsonBody(req: Request): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; resp: Response }> {
  const cl = Number(req.headers.get("content-length") || "0");
  if (Number.isFinite(cl) && cl > MAX_BODY_BYTES) {
    return { ok: false, resp: jsonResp(413, { error: "Vault payload exceeds 2 MiB limit" }) };
  }
  let buf: Uint8Array;
  if (req.body && typeof req.body.getReader === "function") {
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          void reader.cancel().catch(() => {});
          return { ok: false, resp: jsonResp(413, { error: "Vault payload exceeds 2 MiB limit" }) };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    buf = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      buf.set(c, offset);
      offset += c.byteLength;
    }
  } else {
    buf = new Uint8Array(await req.arrayBuffer());
    if (buf.byteLength > MAX_BODY_BYTES) {
      return { ok: false, resp: jsonResp(413, { error: "Vault payload exceeds 2 MiB limit" }) };
    }
  }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(buf));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, resp: jsonResp(400, { error: "Invalid JSON object" }) };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, resp: jsonResp(400, { error: "Malformed JSON body" }) };
  }
}

export class MemorySyncStorage implements SyncStorage {
  private accounts = new Map<string, StoredAccount>();
  private sessions = new Map<string, StoredSession>();

  async getAccount(usernameNorm: string): Promise<StoredAccount | null> {
    const rec = this.accounts.get(usernameNorm);
    return rec ? structuredClone(rec) : null;
  }

  async createAccountIfAbsent(usernameNorm: string, record: StoredAccount): Promise<boolean> {
    if (this.accounts.has(usernameNorm)) return false;
    this.accounts.set(usernameNorm, structuredClone(record));
    return true;
  }

  async updateAccount(
    usernameNorm: string,
    expectedRevision: number,
    next: StoredAccount,
  ): Promise<{ ok: true } | { ok: false; current: StoredAccount | null }> {
    const existing = this.accounts.get(usernameNorm) ?? null;
    if (!existing || existing.revision !== expectedRevision) {
      return { ok: false, current: existing ? structuredClone(existing) : null };
    }
    this.accounts.set(usernameNorm, structuredClone(next));
    return { ok: true };
  }

  async deleteAccount(usernameNorm: string): Promise<void> {
    this.accounts.delete(usernameNorm);
  }

  async getSession(tokenHash: string): Promise<StoredSession | null> {
    const s = this.sessions.get(tokenHash);
    if (!s) return null;
    if (Date.now() > s.expiresAt) {
      this.sessions.delete(tokenHash);
      return null;
    }
    return structuredClone(s);
  }

  async putSession(tokenHash: string, session: StoredSession): Promise<void> {
    this.sessions.set(tokenHash, structuredClone(session));
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
  }

  exportSnapshot(): { accounts: Record<string, StoredAccount>; sessions: Record<string, StoredSession> } {
    return {
      accounts: Object.fromEntries(this.accounts.entries()),
      sessions: Object.fromEntries(this.sessions.entries()),
    };
  }

  importSnapshot(snap: { accounts?: Record<string, StoredAccount>; sessions?: Record<string, StoredSession> }): void {
    this.accounts.clear();
    this.sessions.clear();
    if (snap.accounts) {
      for (const [k, v] of Object.entries(snap.accounts)) this.accounts.set(k, v);
    }
    if (snap.sessions) {
      const now = Date.now();
      for (const [k, v] of Object.entries(snap.sessions)) {
        if (v.expiresAt > now) this.sessions.set(k, v);
      }
    }
  }
}

export function createSyncHandler(opts: SyncHandlerOptions): (req: Request) => Promise<Response> {
  const { storage, pepper = "cadence-sync-pepper-v1", rateLimitDisabled = false } = opts;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  const checkRate = (key: string, limit: number, windowMs = 60_000): boolean => {
    if (rateLimitDisabled) return true;
    const now = Date.now();
    if (buckets.size > 4096) {
      for (const [k, v] of buckets) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }
    const cur = buckets.get(key);
    if (!cur || cur.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (cur.count >= limit) return false;
    cur.count += 1;
    return true;
  };

  const authenticate = async (
    req: Request,
  ): Promise<{ ok: true; account: StoredAccount; tokenHash: string } | { ok: false; resp: Response }> => {
    const auth = req.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) {
      return { ok: false, resp: jsonResp(401, { error: "Missing session token" }) };
    }
    const tokenHash = await sha256Hex(token);
    const session = await storage.getSession(tokenHash);
    if (!session || Date.now() > session.expiresAt) {
      if (session) await storage.deleteSession(tokenHash);
      return { ok: false, resp: jsonResp(401, { error: "Session expired" }) };
    }
    const account = await storage.getAccount(session.username);
    if (!account || account.accountId !== session.accountId || account.sessionGeneration !== session.generation) {
      await storage.deleteSession(tokenHash);
      return { ok: false, resp: jsonResp(401, { error: "Session invalidated" }) };
    }
    return { ok: true, account, tokenHash };
  };

  const mintSession = async (account: StoredAccount): Promise<{ sessionToken: string; expiresAt: string }> => {
    const sessionToken = toB64Url(randomBytes(32));
    const tokenHash = await sha256Hex(sessionToken);
    const expiresAtMs = Date.now() + SESSION_TTL_SEC * 1000;
    await storage.putSession(
      tokenHash,
      {
        accountId: account.accountId,
        username: account.username,
        generation: account.sessionGeneration,
        expiresAt: expiresAtMs,
      },
      SESSION_TTL_SEC,
    );
    return { sessionToken, expiresAt: new Date(expiresAtMs).toISOString() };
  };

  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(req.url);
    const rawPath = url.pathname.replace(/\/+$/, "") || "/";
    // Strip optional /api/sync prefix (Vercel) so both /v1/... and /api/sync/v1/... work identically
    const path = rawPath.startsWith("/api/sync") ? rawPath.slice("/api/sync".length) || "/" : rawPath;
    const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";

    if (req.method === "GET" && (path === "/v1/health" || path === "/health")) {
      return jsonResp(200, { ok: true, version: 1, zeroKnowledge: true });
    }

    if (req.method === "POST" && path === "/v1/auth/params") {
      if (!checkRate(`params:${ip}`, 40)) {
        return jsonResp(429, { error: "Too many requests; wait a moment" });
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.resp;
      const username = normalizeUsername(parsed.data.username);
      if (!username) {
        return jsonResp(400, { error: "Username must be 3–32 characters (letters, numbers, . _ -)" });
      }
      const acc = await storage.getAccount(username);
      if (acc) {
        return jsonResp(200, { kdfSaltB64: acc.kdfSaltB64, kdfParams: acc.kdfParams });
      }
      // Synthetic salt prevents revealing whether a username exists
      const fakeSalt = await syntheticSaltFor(pepper, username);
      return jsonResp(200, { kdfSaltB64: fakeSalt, kdfParams: DEFAULT_KDF });
    }

    if (req.method === "POST" && path === "/v1/auth/register") {
      if (!checkRate(`reg:${ip}`, 15)) {
        return jsonResp(429, { error: "Too many account requests; try again shortly" });
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.resp;
      const username = normalizeUsername(parsed.data.username);
      if (!username) {
        return jsonResp(400, { error: "Username must be 3–32 characters (letters, numbers, . _ -)" });
      }
      const kdfParams = validateKdfParams(parsed.data.kdfParams);
      const kdfSalt = typeof parsed.data.kdfSaltB64 === "string" ? fromB64(parsed.data.kdfSaltB64) : null;
      const authSecret = typeof parsed.data.authSecretB64 === "string" ? fromB64(parsed.data.authSecretB64) : null;
      const initialVault = validateVaultBlob(parsed.data.initialVault);
      if (!kdfParams || !kdfSalt || kdfSalt.length !== 16 || !authSecret || authSecret.length !== 32 || !initialVault) {
        return jsonResp(400, { error: "Invalid encrypted registration envelope" });
      }

      const serverSalt = randomBytes(16);
      const authHash = await hashAuthSecret(authSecret, serverSalt);
      const nowIso = new Date().toISOString();
      const record: StoredAccount = {
        accountId: toB64Url(randomBytes(16)),
        username,
        kdfSaltB64: toB64Url(kdfSalt),
        kdfParams,
        serverSaltB64: toB64Url(serverSalt),
        authHashB64: toB64Url(authHash),
        sessionGeneration: 1,
        revision: 1,
        updatedAt: nowIso,
        vault: initialVault,
      };
      const created = await storage.createAccountIfAbsent(username, record);
      if (!created) {
        return jsonResp(409, { error: "That username is already taken" });
      }
      const { sessionToken, expiresAt } = await mintSession(record);
      return jsonResp(
        201,
        {
          accountId: record.accountId,
          username: record.username,
          sessionToken,
          expiresAt,
          revision: record.revision,
          updatedAt: record.updatedAt,
        },
        { ETag: `"${record.revision}"` },
      );
    }

    if (req.method === "POST" && path === "/v1/auth/login") {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.resp;
      const username = normalizeUsername(parsed.data.username);
      if (!checkRate(`login:${ip}:${username ?? ""}`, 20)) {
        return jsonResp(429, { error: "Too many sign-in attempts; wait a minute" });
      }
      const authSecret = typeof parsed.data.authSecretB64 === "string" ? fromB64(parsed.data.authSecretB64) : null;
      if (!username || !authSecret || authSecret.length !== 32) {
        return jsonResp(401, { error: "Invalid username or password" });
      }
      const account = await storage.getAccount(username);
      if (!account) {
        // Constant-work dummy hash prevents timing leak on unknown usernames
        await hashAuthSecret(authSecret, randomBytes(16));
        return jsonResp(401, { error: "Invalid username or password" });
      }
      const serverSalt = fromB64(account.serverSaltB64);
      const expected = fromB64(account.authHashB64);
      if (!serverSalt || !expected) {
        return jsonResp(500, { error: "Corrupt account verifier" });
      }
      const actual = await hashAuthSecret(authSecret, serverSalt);
      if (!timingSafeEqual(actual, expected)) {
        return jsonResp(401, { error: "Invalid username or password" });
      }
      const { sessionToken, expiresAt } = await mintSession(account);
      return jsonResp(
        200,
        {
          accountId: account.accountId,
          username: account.username,
          sessionToken,
          expiresAt,
          revision: account.revision,
          updatedAt: account.updatedAt,
          kdfSaltB64: account.kdfSaltB64,
          kdfParams: account.kdfParams,
          vault: account.vault,
        },
        { ETag: `"${account.revision}"` },
      );
    }

    if (req.method === "POST" && path === "/v1/auth/logout") {
      const auth = await authenticate(req);
      if (!auth.ok) return auth.resp;
      await storage.deleteSession(auth.tokenHash);
      return jsonResp(200, { ok: true });
    }

    if (req.method === "GET" && path === "/v1/vault") {
      if (!checkRate(`vault:${ip}`, 120)) {
        return jsonResp(429, { error: "Sync rate limit reached" });
      }
      const auth = await authenticate(req);
      if (!auth.ok) return auth.resp;
      const etag = `"${auth.account.revision}"`;
      const inm = (req.headers.get("if-none-match") || "").trim().replace(/^W\//i, "");
      if (inm === etag || inm === String(auth.account.revision)) {
        return new Response(null, { status: 304, headers: corsHeaders({ ETag: etag }) });
      }
      return jsonResp(
        200,
        {
          revision: auth.account.revision,
          updatedAt: auth.account.updatedAt,
          vault: auth.account.vault,
        },
        { ETag: etag },
      );
    }

    if (req.method === "PUT" && path === "/v1/vault") {
      if (!checkRate(`vault:${ip}`, 120)) {
        return jsonResp(429, { error: "Sync rate limit reached" });
      }
      const auth = await authenticate(req);
      if (!auth.ok) return auth.resp;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.resp;
      const baseRevision = Number(parsed.data.baseRevision);
      const vault = validateVaultBlob(parsed.data.vault);
      if (!Number.isInteger(baseRevision) || baseRevision < 0 || !vault) {
        return jsonResp(400, { error: "Invalid vault update envelope" });
      }

      const nextRev = baseRevision + 1;
      const nowIso = new Date().toISOString();
      const updated: StoredAccount = {
        ...auth.account,
        revision: nextRev,
        updatedAt: nowIso,
        vault,
      };
      const res = await storage.updateAccount(auth.account.username, baseRevision, updated);
      if (!res.ok) {
        if (!res.current) return jsonResp(404, { error: "Account not found" });
        return jsonResp(
          409,
          {
            error: "Revision conflict",
            revision: res.current.revision,
            updatedAt: res.current.updatedAt,
            vault: res.current.vault,
          },
          { ETag: `"${res.current.revision}"` },
        );
      }
      return jsonResp(
        200,
        { revision: nextRev, updatedAt: nowIso },
        { ETag: `"${nextRev}"` },
      );
    }

    if (req.method === "POST" && path === "/v1/auth/password") {
      if (!checkRate(`pw:${ip}`, 10)) {
        return jsonResp(429, { error: "Too many password changes; try again later" });
      }
      const auth = await authenticate(req);
      if (!auth.ok) return auth.resp;
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.resp;
      const oldAuth = typeof parsed.data.oldAuthSecretB64 === "string" ? fromB64(parsed.data.oldAuthSecretB64) : null;
      const newAuth = typeof parsed.data.newAuthSecretB64 === "string" ? fromB64(parsed.data.newAuthSecretB64) : null;
      const newSalt = typeof parsed.data.newKdfSaltB64 === "string" ? fromB64(parsed.data.newKdfSaltB64) : null;
      const newKdf = validateKdfParams(parsed.data.newKdfParams);
      const vault = validateVaultBlob(parsed.data.vault);
      const baseRevision = Number(parsed.data.baseRevision);
      if (
        !oldAuth || oldAuth.length !== 32 ||
        !newAuth || newAuth.length !== 32 ||
        !newSalt || newSalt.length !== 16 ||
        !newKdf || !vault || !Number.isInteger(baseRevision)
      ) {
        return jsonResp(400, { error: "Invalid password rotation request" });
      }
      const curServerSalt = fromB64(auth.account.serverSaltB64);
      const curHash = fromB64(auth.account.authHashB64);
      if (!curServerSalt || !curHash) return jsonResp(500, { error: "Corrupt account verifier" });
      const checkOld = await hashAuthSecret(oldAuth, curServerSalt);
      if (!timingSafeEqual(checkOld, curHash)) {
        return jsonResp(401, { error: "Current password is incorrect" });
      }
      const nextServerSalt = randomBytes(16);
      const nextHash = await hashAuthSecret(newAuth, nextServerSalt);
      const nextRev = baseRevision + 1;
      const nowIso = new Date().toISOString();
      const updated: StoredAccount = {
        ...auth.account,
        kdfSaltB64: toB64Url(newSalt),
        kdfParams: newKdf,
        serverSaltB64: toB64Url(nextServerSalt),
        authHashB64: toB64Url(nextHash),
        sessionGeneration: auth.account.sessionGeneration + 1,
        revision: nextRev,
        updatedAt: nowIso,
        vault,
      };
      const res = await storage.updateAccount(auth.account.username, baseRevision, updated);
      if (!res.ok) {
        return jsonResp(409, {
          error: "Sync latest changes before changing password",
          revision: res.current?.revision ?? 0,
          updatedAt: res.current?.updatedAt ?? nowIso,
          vault: res.current?.vault ?? null,
        });
      }
      await storage.deleteSession(auth.tokenHash);
      const { sessionToken, expiresAt } = await mintSession(updated);
      return jsonResp(200, { sessionToken, expiresAt, revision: nextRev, updatedAt: nowIso });
    }

    if (req.method === "DELETE" && path === "/v1/account") {
      if (!checkRate(`del-ip:${ip}`, 5, 10 * 60_000)) {
        return jsonResp(429, { error: "Too many account deletion attempts; please try again later" });
      }
      const auth = await authenticate(req);
      if (!auth.ok) return auth.resp;
      if (!checkRate(`del:${auth.account.username}`, 5, 10 * 60_000)) {
        return jsonResp(429, { error: "Too many account deletion attempts; please try again later" });
      }
      const parsed = await readJsonBody(req);
      if (!parsed.ok) return parsed.resp;
      const authSecret = typeof parsed.data.authSecretB64 === "string" ? fromB64(parsed.data.authSecretB64) : null;
      if (!authSecret || authSecret.length !== 32) {
        return jsonResp(401, { error: "Password verification required" });
      }
      const serverSalt = fromB64(auth.account.serverSaltB64);
      const expected = fromB64(auth.account.authHashB64);
      if (!serverSalt || !expected) return jsonResp(500, { error: "Corrupt account verifier" });
      const actual = await hashAuthSecret(authSecret, serverSalt);
      if (!timingSafeEqual(actual, expected)) {
        return jsonResp(401, { error: "Incorrect password" });
      }
      await storage.deleteSession(auth.tokenHash);
      await storage.deleteAccount(auth.account.username);
      return jsonResp(200, { ok: true });
    }

    return jsonResp(404, { error: "Unknown sync endpoint" });
  };
}
